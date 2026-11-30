const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const STATE_PATH = path.join(os.homedir(), ".gemini", "antigravity-cli", "mode-state.json");
const ROLES_DATA_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "plugin_data", "agy-roles");
const ROLES_FALLBACK_PATH = path.join(os.homedir(), ".gemini", "config", "agy-roles.json");
const DEFAULTS = { ponytail: "full", caveman: "caveman" };
const MAX_CONVERSATIONS = 20;

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const DIM = `${ESC}90m`;
const SEP = `${DIM} │ ${RESET}`;

function readState(statePath = STATE_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(state, statePath = STATE_PATH) {
  const keys = Object.keys(state);
  if (keys.length > MAX_CONVERSATIONS) {
    keys
      .sort((a, b) => (state[a].updatedAt || 0) - (state[b].updatedAt || 0))
      .slice(0, keys.length - MAX_CONVERSATIONS)
      .forEach((k) => delete state[k]);
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const content = JSON.stringify(state, null, 2);
  const tmp = `${statePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, statePath);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
      fs.writeFileSync(statePath, content);
    } else {
      throw err;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function detectInstalledModes(homeDir = os.homedir()) {
  const cfgDir = path.join(homeDir, ".gemini", "config");
  const hasPonytail =
    fs.existsSync(path.join(cfgDir, "rules", "ponytail.md")) ||
    fs.existsSync(path.join(cfgDir, "plugins", "ponytail"));
  const hasCaveman =
    fs.existsSync(path.join(cfgDir, "plugins", "caveman")) ||
    fs.existsSync(path.join(cfgDir, "rules", "caveman.md"));
  return { hasPonytail, hasCaveman };
}

function parseModeUpdates(input, current) {
  const text = String(input || "").trim().toLowerCase();
  if (!text) return null;

  const updates = {};

  // Ponytail commands (ignore one-shot skills like /ponytail-review, /ponytail-audit, etc.)
  const ponyMatch =
    text.match(/(?:^|\s)[/@$]ponytail(?::ponytail)?(?:\s+(lite|full|ultra|off))?(?=$|\s|[.,!?])/) ||
    text.match(/^ponytail\s+(lite|full|ultra|off)\s*$/);
  if (ponyMatch && !/[/@$]ponytail-/.test(text)) {
    const arg = ponyMatch[1];
    if (arg) {
      updates.ponytail = arg;
    } else if (/^\s*[/@$]ponytail(?::ponytail)?\s*$/.test(text) && current.ponytail === "off") {
      updates.ponytail = DEFAULTS.ponytail;
    }
  } else if (/\b(?:stop ponytail|ponytail off|disable ponytail)\b/.test(text)) {
    updates.ponytail = "off";
  }

  // Caveman commands (ignore /caveman-* skills and /caveman status)
  if (/\b(?:stop caveman|normal mode)\b/.test(text) || /(?:^|\s)\/caveman\s+off(?=$|\s)/.test(text)) {
    updates.caveman = "off";
  } else if (/(?:^|\s)\/megacave(?=$|\s)/.test(text) || /(?:^|\s)\/caveman\s+wenyan(?=$|\s)/.test(text)) {
    updates.caveman = "megacave";
  } else if (/(?:^|\s)\/ultracave(?=$|\s)/.test(text) || /(?:^|\s)\/caveman\s+ultra(?=$|\s)/.test(text)) {
    updates.caveman = "ultracave";
  } else if (
    /(?:^|\s)\/caveman(?:\s+full)?(?=$|\s)/.test(text) &&
    !/(?:^|\s)\/caveman\s+(?:status|off|ultra|wenyan)\b/.test(text)
  ) {
    updates.caveman = "caveman";
  } else if (/\b(?:caveman mode|talk like caveman)\b/.test(text)) {
    updates.caveman = "caveman";
  }

  return Object.keys(updates).length ? updates : null;
}

function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

function formatPonytailBadge(mode) {
  if (mode === "off") return `${DIM}[PONYTAIL:OFF]${RESET}`;
  const color = mode === "ultra" ? `${ESC}38;5;173m` : `${ESC}38;5;108m`;
  return `${color}[PONYTAIL:${mode.toUpperCase()}]${RESET}`;
}

function formatCavemanBadge(mode) {
  if (mode === "off") return `${DIM}[CAVEMAN:OFF]${RESET}`;
  if (mode === "ultracave") return `${ESC}38;5;214m[ULTRACAVE]${RESET}`;
  if (mode === "megacave") return `${ESC}38;5;177m[MEGACAVE]${RESET}`;
  return `${ESC}38;5;117m[CAVEMAN]${RESET}`;
}

function formatContextBar(ctx, width = 10) {
  const rawPct = ctx && typeof ctx.used_percentage === "number" ? ctx.used_percentage : 0;
  const pct = Math.max(0, Math.min(100, rawPct));
  const filled = Math.round((pct / 100) * width);
  const empty = Math.max(0, width - filled);
  const color = pct >= 85 ? `${ESC}31m` : pct >= 60 ? `${ESC}33m` : `${ESC}32m`;
  const bar = `${color}${"█".repeat(filled)}${DIM}${"░".repeat(empty)}${RESET}`;
  const pctLabel = `${color}${Math.round(pct)}%${RESET}`;

  const maxTokens = ctx && typeof ctx.context_window_size === "number" ? ctx.context_window_size : 0;
  if (maxTokens > 0) {
    const usedTokens = Math.round((pct / 100) * maxTokens);
    return { bar, pctLabel, tokens: `${DIM}(${formatTokens(usedTokens)}/${formatTokens(maxTokens)})${RESET}` };
  }
  return { bar, pctLabel, tokens: "" };
}

function readAdvisorStatus(rolesDir = ROLES_DATA_DIR) {
  const cfgPath = fs.existsSync(path.join(rolesDir, "roles.json"))
    ? path.join(rolesDir, "roles.json")
    : ROLES_FALLBACK_PATH;
  let mode = "off";
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
    const rawMode = String(cfg?.options?.advisorMode || "off").toLowerCase();
    if (rawMode === "edits" || rawMode === "always" || rawMode === "off") mode = rawMode;
  } catch {
    return { mode: "off", running: false, last: "" };
  }

  let running = false;
  try {
    const lockPath = path.join(rolesDir, "advisor.running");
    if (fs.existsSync(lockPath)) {
      const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (ageMs >= 0 && ageMs < 45_000) running = true;
    }
  } catch {
    // ignore
  }

  let last = "";
  try {
    const logPath = path.join(rolesDir, "advisor.log");
    if (fs.existsSync(logPath)) {
      const lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        const entry = JSON.parse(lines[i]);
        if (entry?.status === "error") {
          last = "err";
          break;
        }
        if (entry?.verdict) {
          last = String(entry.verdict).toLowerCase();
          break;
        }
      }
    }
  } catch {
    // ignore
  }

  return { mode, running, last };
}

function formatAdvisorBadge(status, compact = false) {
  if (!status || status.mode === "off") return `${DIM}[ADVISOR:OFF]${RESET}`;
  if (status.running) return `${ESC}38;5;51m[ADVISOR:REVIEWING]${RESET}`;
  const modeLabel = status.mode.toUpperCase();
  if (!compact && status.last) {
    const tag = status.last.toUpperCase();
    const color =
      status.last === "blocker" || status.last === "err"
        ? `${ESC}31m`
        : status.last === "concern"
          ? `${ESC}38;5;214m`
          : status.mode === "always"
            ? `${ESC}38;5;221m`
            : `${ESC}38;5;114m`;
    return `${color}[ADVISOR:${modeLabel}·${tag}]${RESET}`;
  }
  const color = status.mode === "always" ? `${ESC}38;5;221m` : `${ESC}38;5;114m`;
  return `${color}[ADVISOR:${modeLabel}]${RESET}`;
}

function visibleLength(str) {
  return String(str || "").replace(/\x1b\[[0-9;]*m/g, "").length;
}

function renderStatusLine(payload, statePath = STATE_PATH, rolesDir = ROLES_DATA_DIR, homeDir = os.homedir()) {
  const state = readState(statePath);
  const convId = payload.conversation_id || payload.session_id || "";
  const convState = convId && state[convId] ? state[convId] : {};
  const modes = { ...DEFAULTS, ...convState };
  const installed = detectInstalledModes(homeDir);
  const termWidth = Number(payload.terminal_width) || 120;
  const advisor = readAdvisorStatus(rolesDir);

  const badgeParts = [];
  if (installed.hasPonytail || convState.ponytail) badgeParts.push(formatPonytailBadge(modes.ponytail));
  if (installed.hasCaveman || convState.caveman) badgeParts.push(formatCavemanBadge(modes.caveman));
  badgeParts.push(formatAdvisorBadge(advisor, termWidth < 85));

  const badges = badgeParts.join(" ");
  const barWidth = termWidth < 55 ? 6 : 10;
  const { bar, pctLabel, tokens } = formatContextBar(payload.context_window, barWidth);

  let ctxText = `${bar} ${pctLabel}`;
  if (tokens && termWidth >= 65) ctxText += ` ${tokens}`;

  const gap = termWidth - visibleLength(badges) - visibleLength(ctxText);
  if (gap >= 2) {
    return `${badges}${" ".repeat(gap)}${ctxText}`;
  }
  return `${badges}${SEP}${ctxText}`;
}

function runHook(rawInput, statePath = STATE_PATH) {
  const payload = rawInput ? JSON.parse(rawInput.replace(/^\uFEFF/, "")) : {};
  if (payload.invocationNum) return "{}";

  const convId = payload.conversationId || payload.sessionId || "default";
  const state = readState(statePath);
  const current = { ...DEFAULTS, ...(state[convId] || {}) };
  const updates = parseModeUpdates(payload.lastUserInput, current);
  if (updates) {
    state[convId] = { ...current, ...updates, updatedAt: Date.now() };
    writeState(state, statePath);
  }
  return "{}";
}

function readStdinWithTimeout(timeoutMs = 300) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let buf = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.pause();
      try {
        process.stdin.destroy();
      } catch {
        // ignore pipe teardown errors on Windows
      }
      resolve(buf.trim());
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

async function main() {
  // Never exit non-zero on EPIPE / closed pipes if agy cancels a superseded statusline refresh.
  process.stdout.on("error", () => {});
  process.stdin.on("error", () => {});
  process.on("uncaughtException", () => process.exit(0));

  const timeoutMs = Number(process.env.AGY_STATUSLINE_STDIN_TIMEOUT_MS) || 300;
  const raw = await readStdinWithTimeout(timeoutMs);

  if (process.argv.includes("--hook")) {
    try {
      process.stdout.write(runHook(raw));
    } catch {
      process.stdout.write("{}");
    }
    return;
  }

  try {
    const payload = raw ? JSON.parse(raw.replace(/^\uFEFF/, "")) : {};
    process.stdout.write(renderStatusLine(payload));
  } catch {
    process.stdout.write(renderStatusLine({}));
  }
}

if (require.main === module) {
  main().catch(() => {
    try {
      process.stdout.write(renderStatusLine({}));
    } catch {
      // ignore
    }
  });
}

module.exports = {
  detectInstalledModes,
  parseModeUpdates,
  readAdvisorStatus,
  formatAdvisorBadge,
  renderStatusLine,
  runHook,
  formatTokens,
  formatContextBar,
};
