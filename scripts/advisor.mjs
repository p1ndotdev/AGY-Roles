import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getConfigPath,
  getEnv,
  getSettingsPath,
  isNativeModel,
  loadConfig,
  readJsonSafe,
  runRole,
  safeWriteFile,
} from "./roles-core.mjs";
import { loadWatchdogFiles } from "./context-loader.mjs";

export const ADVISOR_MODES = ["off", "edits", "always"];
export const ADVISOR_SEVERITIES = ["nit", "concern", "blocker"];

const SEVERITY_RANK = { ok: 0, nit: 1, concern: 2, blocker: 3 };

// Content-free filler phrases that should never interrupt the primary agent (adapted from oh-my-pi emission-guard).
const CONTENT_FREE_PHRASES = new Set([
  "stop",
  "stop here",
  "stop now",
  "halt",
  "abort",
  "done",
  "task done",
  "task complete",
  "complete",
  "finished",
  "ok",
  "okay",
  "ok done",
  "no issue",
  "no issues",
  "no issue continue",
  "no concerns",
  "no concern",
  "nothing to add",
  "nothing to flag",
  "nothing to report",
  "no notes",
  "no further input",
  "no further input needed",
  "no further advice",
  "lgtm",
  "looks good",
  "all good",
  "agent is on track",
  "agent on track",
  "on track",
  "continue",
  "carry on",
]);

export function normalizeAdvisorNote(note) {
  return String(note || "")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function isContentFreeAdvisorNote(note) {
  const norm = normalizeAdvisorNote(note);
  return !norm || CONTENT_FREE_PHRASES.has(norm);
}

export function redactSecrets(text) {
  return String(text || "")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/\bsk-[0-9A-Za-z_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[0-9A-Za-z_]{20,}\b/g, "[REDACTED]")
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|auth[_-]?token|access[_-]?token|secret|password)\s*[:=]\s*["']?)([^\s"',;}{]{8,})/gi, "$1[REDACTED]");
}
// shortcut: excludes run_command/run_checks so read-only shell checks don't trigger edits mode; shell-based file edits require advisorMode="always"
const EDITING_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "mcp_agy-fast_fast_apply_edits",
]);

function stripUserRequestTags(text) {
  const s = String(text || "").trim();
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : s).trim();
}

function normalizePathMaybeUri(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      return s.replace(/^file:\/\/\/?/i, "");
    }
  }
  return s;
}

function summarizeToolCall(tc) {
  const name = String(tc?.name || "unknown");
  const args = tc?.args && typeof tc.args === "object" ? tc.args : {};
  if (args.Path || args.path) return `${name}(${args.Path || args.path})`;
  if (args.CommandLine || args.command) {
    const cmd = String(args.CommandLine || args.command).slice(0, 80);
    return `${name}(${cmd})`;
  }
  if (Array.isArray(args.edits)) {
    const paths = args.edits.map((e) => e?.path).filter(Boolean).slice(0, 6);
    return `${name}(${paths.join(", ")})`;
  }
  if (name === "mcp_agy-roles_roles_run_role") {
    return `${name}(role=${args.role || "?"}, mode=${args.mode || "research"})`;
  }
  return name;
}

function isMutatingToolCall(tc) {
  const name = String(tc?.name || "");
  if (EDITING_TOOLS.has(name)) return true;
  if (name === "mcp_agy-roles_roles_run_role") {
    if (String(tc?.args?.mode || "").toLowerCase() === "edit") return true;
    if (Array.isArray(tc?.args?.tasks) && tc.args.tasks.some((t) => String(t?.mode || "").toLowerCase() === "edit")) {
      return true;
    }
  }
  return false;
}

export function getAdvisorLogPath(configPath = getConfigPath()) {
  return path.join(path.dirname(configPath), "advisor.log");
}

function appendAdvisorLog(configPath, entry) {
  try {
    const p = getAdvisorLogPath(configPath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let lines = [];
    if (fs.existsSync(p)) {
      lines = fs.readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-79);
    }
    lines.push(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
    safeWriteFile(p, lines.join("\n") + "\n");
  } catch {
    // never let logging fail a hook
  }
}

export function readAdvisorLog(configPath = getConfigPath(), limit = 10) {
  const p = getAdvisorLogPath(configPath);
  if (!fs.existsSync(p)) return [];
  const lines = fs.readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(-limit).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return { raw: l };
    }
  });
}

export function extractLatestTurnDelta(transcriptPath, { maxChars = 7500 } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const raw = fs.readFileSync(transcriptPath, "utf8").trim();
  if (!raw) return null;

  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  if (entries.length === 0) return null;

  // Locate the start of the most recent user turn.
  let startIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === "USER_INPUT") {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) return null;

  const slice = entries.slice(startIdx);
  const userStepIndex = slice[0]?.step_index ?? startIdx;
  const userText = stripUserRequestTags(slice[0]?.content || "");
  const toolSummaries = [];
  const toolOutputs = [];
  const pendingTasks = new Set();
  let hadEdits = false;
  let assistantResponse = "";
  let lastPlannerHadToolCalls = false;

  const formatToolExcerpt = (rawContent) => {
    const cleaned = String(rawContent || "")
      .replace(/^(?:Created At|Completed At):[^\r\n]*\r?\n?/gim, "")
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!cleaned) return "";
    const safe = redactSecrets(cleaned);
    if (safe.length <= 320) return safe;
    return `${safe.slice(0, 220)}\n... [elided] ...\n${safe.slice(-80)}`;
  };

  for (let i = 1; i < slice.length; i++) {
    const item = slice[i];
    if (item?.type === "PLANNER_RESPONSE") {
      const hasCalls = Array.isArray(item.tool_calls) && item.tool_calls.length > 0;
      lastPlannerHadToolCalls = hasCalls;
      if (hasCalls) {
        for (const tc of item.tool_calls) {
          if (isMutatingToolCall(tc)) hadEdits = true;
          toolSummaries.push(summarizeToolCall(tc));
        }
      }
      if (typeof item.content === "string" && item.content.trim()) {
        assistantResponse = item.content.trim();
      }
    } else if (item?.type === "GENERIC" && typeof item.content === "string") {
      const bgMatch = item.content.match(/Tool is running as a background task with task id:\s*(\S+)/i);
      if (bgMatch) {
        pendingTasks.add(bgMatch[1]);
      } else {
        const excerpt = formatToolExcerpt(item.content);
        if (excerpt) toolOutputs.push(excerpt);
      }
    } else if (item?.type === "SYSTEM_MESSAGE" && typeof item.content === "string") {
      for (const m of item.content.matchAll(/Task id\s+"([^"]+)"\s+finished/gi)) {
        pendingTasks.delete(m[1]);
      }
      for (const m of item.content.matchAll(/\bsender=(\S+)/gi)) {
        if (/finished with result/i.test(item.content)) pendingTasks.delete(m[1]);
      }
    }
  }

  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}... [truncated]` : s);
  const toolGuidance = hadEdits
    ? 'Use read-only tools only if needed to verify a concrete suspicion.'
    : 'Do not call any tools; review directly from the summary below.';
  const briefParts = [
    'Review the primary agent\'s latest completed turn and return ONLY JSON: {"verdict":"ok|nit|concern|blocker","note":"1 concise line in the same language as the user"}.',
    `Even when verdict="ok", put a brief 1-line check summary in "note". ${toolGuidance}`,
    "",
    `## User request\n${clip(userText, 1800)}`,
  ];
  if (toolSummaries.length > 0) {
    briefParts.push(`## Tool calls (${toolSummaries.length})\n- ${toolSummaries.slice(-25).join("\n- ")}`);
  }
  if (toolOutputs.length > 0) {
    let outChars = 0;
    const picked = [];
    for (const ex of toolOutputs.slice(-8)) {
      if (outChars + ex.length > 2200) break;
      picked.push(ex);
      outChars += ex.length;
    }
    if (picked.length > 0) {
      briefParts.push(
        `## Tool outputs (excerpts, elided parts are unknown)\n${picked.map((x, idx) => `[${idx + 1}] ${x}`).join("\n\n")}`
      );
    }
  }
  if (assistantResponse) {
    briefParts.push(`## Primary agent final response\n${clip(assistantResponse, 3500)}`);
  }

  let brief = redactSecrets(briefParts.join("\n\n"));
  if (brief.length > maxChars) brief = brief.slice(0, maxChars) + "\n... [truncated]";

  return {
    userStepIndex,
    userText,
    toolCalls: toolSummaries,
    toolOutputs,
    hadEdits,
    hasPendingBackgroundTask: pendingTasks.size > 0,
    assistantResponse,
    lastPlannerHadToolCalls,
    brief,
  };
}

export function parseAdvisorVerdict(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return { verdict: "ok", note: "" };

  const tryParse = (candidate) => {
    try {
      const obj = JSON.parse(candidate);
      if (!obj || typeof obj !== "object") return null;
      const v = String(obj.verdict || obj.severity || "ok").trim().toLowerCase();
      const verdict = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, v) ? v : "ok";
      const note = String(obj.note || obj.summary || "").trim();
      return { verdict, note };
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct) return direct;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) {
    const parsed = tryParse(fenced[1]);
    if (parsed) return parsed;
  }

  const braceStart = text.indexOf("{");
  const braceEnd = text.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    const parsed = tryParse(text.slice(braceStart, braceEnd + 1));
    if (parsed) return parsed;
  }

  return { verdict: "ok", note: text.slice(0, 220) };
}

export function meetsSeverity(verdict, minSeverity = "concern") {
  const rank = SEVERITY_RANK[String(verdict || "ok").toLowerCase()] ?? 0;
  const minRank = SEVERITY_RANK[String(minSeverity || "concern").toLowerCase()] ?? 2;
  return rank >= minRank && rank > 0;
}

function getSeenAdvisorPath(configPath) {
  return path.join(path.dirname(configPath), "seen-advisor.json");
}

function normalizeSeenRec(raw) {
  const rec = raw && typeof raw === "object" ? raw : {};
  const noteRanks = rec.noteRanks && typeof rec.noteRanks === "object" ? { ...rec.noteRanks } : {};
  if (Array.isArray(rec.notes)) {
    for (const fp of rec.notes) {
      if (fp && !noteRanks[fp]) noteRanks[fp] = 2;
    }
  }
  return {
    turns: Array.isArray(rec.turns) ? rec.turns : [],
    noteRanks,
    turnCount: typeof rec.turnCount === "number" && Number.isFinite(rec.turnCount) ? rec.turnCount : 0,
    lastInterruptTurn:
      typeof rec.lastInterruptTurn === "number" && Number.isFinite(rec.lastInterruptTurn)
        ? rec.lastInterruptTurn
        : null,
  };
}

function markAndCheckTurnReviewed(configPath, conversationId, turnKey) {
  if (!conversationId || turnKey === undefined || turnKey === null) {
    return { alreadyReviewed: false, turnCount: 0, lastInterruptTurn: null };
  }
  const p = getSeenAdvisorPath(configPath);
  const map = readJsonSafe(p, {});
  const rec = normalizeSeenRec(map[conversationId]);
  const key = String(turnKey);
  if (rec.turns.includes(key)) {
    return { alreadyReviewed: true, turnCount: rec.turnCount, lastInterruptTurn: rec.lastInterruptTurn };
  }
  rec.turns = [...rec.turns.slice(-29), key];
  rec.turnCount += 1;
  map[conversationId] = rec;
  const keys = Object.keys(map);
  if (keys.length > 40) {
    for (const k of keys.slice(0, keys.length - 40)) delete map[k];
  }
  safeWriteFile(p, JSON.stringify(map));
  return { alreadyReviewed: false, turnCount: rec.turnCount, lastInterruptTurn: rec.lastInterruptTurn };
}

function checkAndRecordNoteSeverity(configPath, conversationId, note, verdict) {
  if (!conversationId || !note) return false;
  const norm = normalizeAdvisorNote(note);
  if (!norm) return true;
  const fp = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
  const rank = SEVERITY_RANK[String(verdict || "ok").toLowerCase()] ?? 0;
  const p = getSeenAdvisorPath(configPath);
  const map = readJsonSafe(p, {});
  const rec = normalizeSeenRec(map[conversationId]);
  const prevRank = Number(rec.noteRanks[fp]) || 0;
  // Suppress equal-or-lower severity repeats; allow real escalations (nit -> concern -> blocker).
  if (rank <= prevRank) return true;
  rec.noteRanks[fp] = rank;
  const fpKeys = Object.keys(rec.noteRanks);
  if (fpKeys.length > 40) {
    for (const k of fpKeys.slice(0, fpKeys.length - 40)) delete rec.noteRanks[k];
  }
  map[conversationId] = rec;
  safeWriteFile(p, JSON.stringify(map));
  return false;
}

function recordAdvisorInterrupt(configPath, conversationId, turnCount) {
  if (!conversationId) return;
  const p = getSeenAdvisorPath(configPath);
  const map = readJsonSafe(p, {});
  const rec = normalizeSeenRec(map[conversationId]);
  rec.lastInterruptTurn = turnCount;
  map[conversationId] = rec;
  safeWriteFile(p, JSON.stringify(map));
}

export async function runAdvisorHook(
  payload,
  {
    event = "post-invocation",
    configPath = getConfigPath(),
    settingsPath = getSettingsPath(),
    baseUrl = getEnv("GOOGLE_GEMINI_BASE_URL"),
    apiKey = getEnv("GEMINI_API_KEY"),
    fetchImpl = globalThis.fetch,
  } = {}
) {
  try {
    const config = loadConfig(configPath);
    const advisorMode = config.options?.advisorMode || "off";
    const minSeverity = config.options?.advisorMinSeverity || "concern";
    const immuneTurns =
      typeof config.options?.advisorImmuneTurns === "number" && Number.isFinite(config.options.advisorImmuneTurns)
        ? config.options.advisorImmuneTurns
        : 3;

    if (advisorMode === "off") return {};
    if (event === "stop" && payload?.continuationActive) return {};
    if (event === "stop" && payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") return {};

    if (!baseUrl || !apiKey) {
      appendAdvisorLog(configPath, { event, status: "skip", reason: "missing_api_key" });
      return {};
    }

    const targetRole = config.roles?.advisor?.model
      ? "advisor"
      : config.roles?.smart?.model
        ? "smart"
        : "";
    if (!targetRole || isNativeModel(config.roles[targetRole].model)) {
      appendAdvisorLog(configPath, { event, status: "skip", reason: "no_api_advisor_model" });
      return {};
    }

    const delta = extractLatestTurnDelta(payload?.transcriptPath);
    if (!delta) {
      // Child subagents have no USER_INPUT steps; skip quietly without spamming advisor.log.
      return {};
    }

    // In PostInvocation, skip intermediate tool-call invocations; only review when the model produced a final reply.
    if (event === "post-invocation" && delta.lastPlannerHadToolCalls) {
      return {};
    }
    if (!delta.assistantResponse) {
      return {};
    }
    // Skip yields where a background task launched in this turn hasn't reported finished yet
    // (don't mark the turn reviewed so the real final answer gets reviewed once the task finishes).
    if (delta.hasPendingBackgroundTask) {
      appendAdvisorLog(configPath, { event, status: "skip", reason: "background_task_pending" });
      return {};
    }
    if (advisorMode === "edits" && !delta.hadEdits) {
      appendAdvisorLog(configPath, { event, status: "skip", reason: "no_edits_in_turn" });
      return {};
    }

    // Hard 1-review-per-user-turn loop guard so force_continue never triggers a second advisor call on the same turn.
    const turnState = markAndCheckTurnReviewed(configPath, payload?.conversationId, delta.userStepIndex);
    if (turnState.alreadyReviewed) {
      return {};
    }

    const rawCwd = payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : "");
    const cwd = normalizePathMaybeUri(rawCwd);
    if (!cwd) {
      appendAdvisorLog(configPath, { event, status: "skip", reason: "missing_cwd" });
      return {};
    }

    const watchdogText = loadWatchdogFiles(cwd, configPath);
    const lockPath = path.join(path.dirname(configPath), "advisor.running");
    let res;
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(lockPath, String(process.pid), "utf8");
      res = await runRole({
        role: targetRole,
        prompt: delta.brief,
        mode: "research",
        cwd,
        timeoutSeconds: 28,
        // Give read-only tool rounds only when the turn touched files/commands; pure Q&A reviews finish in 1 fast call.
        maxToolRounds: delta.hadEdits ? 3 : 0,
        configPath,
        settingsPath,
        baseUrl,
        apiKey,
        fetchImpl,
        inheritOverride: { inheritRules: false, inheritSkills: false },
        extraSystemText: watchdogText,
      });
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    const parsed = parseAdvisorVerdict(res.response);
    // Suppress content-free filler ("Stop.", "LGTM", "Done.") from ever interrupting the primary agent.
    if (parsed.verdict !== "ok" && isContentFreeAdvisorNote(parsed.note)) {
      parsed.verdict = "ok";
    }
    const displayNote = parsed.note || (parsed.verdict === "ok" ? "OK — no issues spotted." : "");

    const meetsMin = Boolean(parsed.note && meetsSeverity(parsed.verdict, minSeverity));
    const isDup = meetsMin ? checkAndRecordNoteSeverity(configPath, payload?.conversationId, parsed.note, parsed.verdict) : false;
    const inCooldown =
      meetsMin &&
      !isDup &&
      parsed.verdict !== "blocker" &&
      immuneTurns > 0 &&
      turnState.lastInterruptTurn !== null &&
      turnState.turnCount - turnState.lastInterruptTurn <= immuneTurns;

    const shouldInterrupt = meetsMin && !isDup && !inCooldown;
    if (shouldInterrupt) {
      recordAdvisorInterrupt(configPath, payload?.conversationId, turnState.turnCount);
    }

    appendAdvisorLog(configPath, {
      event,
      status: shouldInterrupt ? "interrupt" : inCooldown ? "cooldown" : isDup ? "deduped" : "noted",
      model: res.model,
      verdict: parsed.verdict,
      durationSec: Number((res.durationSeconds || 0).toFixed(2)),
      note: displayNote.slice(0, 240),
    });

    const headerLine = `advisor (${parsed.verdict} · ${res.model}): ${displayNote}`;

    if (event === "stop") {
      if (!shouldInterrupt) return {};
      return {
        decision: "continue",
        reason: `${headerLine}\n\n<advisory role="advisor" model="${res.model}" severity="${parsed.verdict}" guidance="weigh critically; fix if valid, or briefly explain why not">\n${parsed.note}\n</advisory>`,
      };
    }

    // PostInvocation supports visible `injectSteps` even when terminationBehavior is "" (no extra turn)!
    if (shouldInterrupt) {
      const msg = [
        headerLine,
        "",
        `<advisory role="advisor" model="${res.model}" severity="${parsed.verdict}" guidance="weigh critically; fix if valid, or briefly explain why not">`,
        parsed.note,
        "</advisory>",
      ].join("\n");
      return {
        injectSteps: [{ systemMessage: { systemMessage: msg } }],
        terminationBehavior: "force_continue",
      };
    }

    return {
      injectSteps: [{ systemMessage: { systemMessage: headerLine } }],
      terminationBehavior: "",
    };
  } catch (err) {
    appendAdvisorLog(configPath, {
      event,
      status: "error",
      error: err?.message || String(err),
    });
    return {};
  }
}

export async function runAdvisorStopHook(payload, opts = {}) {
  return runAdvisorHook(payload, { ...opts, event: "stop" });
}
