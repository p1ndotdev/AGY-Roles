import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  ADVISOR_MODES,
  ADVISOR_SEVERITIES,
  DELEGATION_MODES,
  NATIVE_MODELS,
  PROMPT_MODES,
  ROLE_NAMES,
  ensurePromptFile,
  formatRolesMarkdown,
  formatSessionSummary,
  getConfigPath,
  getCustomModelMap,
  getPromptsDir,
  getSettingsPath,
  listAvailableModels,
  loadConfig,
  loadRolePrompt,
  readJsonSafe,
  resetPromptFile,
  resetRoles,
  safeWriteFile,
  setConfigOptions,
  setRoleEntries,
  setRolePromptMode,
} from "./roles-core.mjs";
import { readAdvisorLog, runAdvisorHook, runAdvisorStopHook } from "./advisor.mjs";
import { openFileInEditor } from "./roles-tui.mjs";

const require = createRequire(import.meta.url);
const statuslineMod = require("./statusline.js");

function getSeenSessionsPath(configPath = getConfigPath()) {
  return path.join(path.dirname(configPath), "seen-sessions.json");
}

function getSeenSummary(conversationId, configPath = getConfigPath()) {
  if (!conversationId) return "";
  const map = readJsonSafe(getSeenSessionsPath(configPath), {});
  return typeof map[conversationId] === "string" ? map[conversationId] : "";
}

function setSeenSummary(conversationId, summary, configPath = getConfigPath()) {
  if (!conversationId) return;
  const p = getSeenSessionsPath(configPath);
  const map = readJsonSafe(p, {});
  map[conversationId] = summary;
  // Bound stored conversation entries so the tracking file stays tiny.
  const keys = Object.keys(map);
  if (keys.length > 50) {
    for (const k of keys.slice(0, keys.length - 50)) delete map[k];
  }
  safeWriteFile(p, JSON.stringify(map));
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function respondSystem(markdown) {
  // shortcut: agy v1.5.18 panics in scrubMessage if systemMessage.metadata is set; keep plain systemMessage until agy fixes it.
  out({
    injectSteps: [{ systemMessage: { systemMessage: markdown } }],
    terminationBehavior: "terminate",
  });
}

function respondError(message) {
  out({
    injectSteps: [{ errorMessage: { userMessage: message } }],
    terminationBehavior: "terminate",
  });
}

function handleSessionStart(payload) {
  const summary = formatSessionSummary(loadConfig());
  if (!summary) {
    out({});
    return;
  }
  if (payload?.conversationId) {
    setSeenSummary(payload.conversationId, summary);
  }
  out({
    injectSteps: [{ systemMessage: { systemMessage: summary } }],
  });
}

function launchTerminalPopup() {
  const tuiScript = path.resolve(import.meta.dirname, "roles-tui.mjs");
  const childEnv = {
    ...process.env,
    AGY_ROLES_CONFIG: getConfigPath(),
    AGY_SETTINGS_PATH: getSettingsPath(),
  };

  if (process.env.AGY_ROLES_NO_SPAWN_UI === "1") {
    return { launched: true, command: `node "${tuiScript}"` };
  }

  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", "start", "agy-roles Setup", process.execPath, tuiScript], {
      detached: true,
      stdio: "ignore",
      env: childEnv,
      windowsHide: false,
    });
    child.unref();
    return { launched: true, command: `node "${tuiScript}"` };
  }

  if (process.platform === "darwin") {
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(tuiScript)}`;
    const child = spawn("osascript", ["-e", `tell application "Terminal" to do script ${JSON.stringify(cmd)}`], {
      detached: true,
      stdio: "ignore",
      env: childEnv,
    });
    child.unref();
    return { launched: true, command: `node "${tuiScript}"` };
  }

  return { launched: false, command: `node "${tuiScript}"` };
}

async function formatModelsMarkdown() {
  const { external, builtin, currentSettingsModel, warning } = await listAvailableModels();
  const lines = ["### Available Models (`agy-roles`)", ""];
  if (warning) lines.push(`> ${warning}`, "");

  lines.push("**Native OAuth / Antigravity Subagent tiers (works on both OAuth & API):**");
  for (const m of NATIVE_MODELS) {
    lines.push(`- \`${m.id}\` — ${m.label}`);
  }
  lines.push("");

  if (external.length > 0) {
    lines.push("**External / Custom API models:**");
    for (const m of external) {
      lines.push(`- \`${m.label}\` (api: \`${m.apiModel}\`)`);
    }
    lines.push("");
  }
  if (builtin.length > 0) {
    lines.push("**Built-in Gemini models:**");
    for (const m of builtin) {
      lines.push(`- \`${m.id}\` — ${m.label}`);
    }
    lines.push("");
  }
  if (currentSettingsModel) {
    lines.push(`Current \`settings.json\` model: \`${currentSettingsModel}\``);
  }
  return lines.join("\n");
}

function formatHelpMarkdown() {
  return [
    "### `/roles` Commands (0 tokens)",
    "",
    "- `/roles` (or `/agy-roles:roles`) — Open popup Terminal UI for Model, Thinking & Prompt setup",
    "- `/roles show` — Show current role mappings, inherit settings & prompt status",
    "- `/roles models` — List Native OAuth tiers, external & built-in models",
    "- `/roles set <role> <model>[:effort][,<fallback>...]` — Set a role directly",
    "- `/roles delegation <off|balanced|eager|always>` — Set how often main delegates to other roles (alias: `/roles mode`)",
    "- `/roles advisor <off|edits|always>` — Enable/configure PostInvocation reviewer (`min <nit|concern|blocker>`, `immune <0-10>`, `log`)",
    "- `/roles statusline <on|off>` — Configure `agy` status line with Ponytail, Caveman, Advisor & context window bar",
    "- `/roles prompt [show|mode|edit|reset] [role|global]` — View, switch mode, edit, or reset custom system prompts",
    "- `/roles inherit <rules|skills> <on|off>` — Toggle inheriting user/plugin rules or skills",
    "- `/roles reset [role|all]` — Clear one or all roles",
    "- `/roles ask` — Inline `ask_question` wizard fallback (for SSH/headless)",
    "",
    `Valid roles: ${ROLE_NAMES.map((r) => `\`${r}\``).join(", ")}`,
    "Native OAuth tiers: `native:pro`, `native:flash`, `native:flash_lite`, `native:inherit`",
  ].join("\n");
}

function formatPromptsMarkdown(configPath, target = "") {
  const cfg = loadConfig(configPath);
  const subRoles = ROLE_NAMES.filter((r) => r !== "main");
  const validTargets = [...subRoles, "global"];
  const list = target ? [target] : validTargets;
  const lines = [`### Role System Prompts (\`${getPromptsDir(configPath)}\`)`, "", "- **`main`**: _(uses agy built-in prompt)_"];
  for (const t of list) {
    if (!validTargets.includes(t)) {
      throw new Error(`Invalid prompt target "${t}". Valid: ${validTargets.join(", ")} (main uses agy's built-in prompt).`);
    }
    if (t === "global") {
      const info = loadRolePrompt(configPath, "main");
      lines.push(`- **\`global\`** (${info.globalExtra ? "custom" : "none"}): ${info.globalExtra ? info.globalExtra.slice(0, 180) : "_(empty)_"}`);
    } else {
      const pm = cfg.roles[t]?.promptMode || "default";
      const info = loadRolePrompt(configPath, t, pm);
      lines.push(`- **\`${t}\`** (${info.mode}): ${info.rolePrompt.slice(0, 180)}`);
    }
  }
  lines.push(
    "",
    "Switch mode: `/roles prompt mode <smart|fast|plan|commit> <default|agy|custom>` · Edit custom file: `/roles prompt <role|global>` · Reset: `/roles prompt reset <role|global|all>`."
  );
  return lines.join("\n");
}

async function handlePreInvocation(payload) {
  // Only intercept the initial user turn (not follow-up tool loop invocations).
  if (payload.invocationNum) {
    out({});
    return;
  }
  const input = String(payload.lastUserInput || "").trim();
  const match = input.match(/^\/(?:agy-roles:)?roles(?:\s+([\s\S]+))?$/i);
  if (!match) {
    // Track Ponytail/Caveman slash commands for the bundled statusline.
    if (/(?:ponytail|caveman|ultracave|megacave|normal mode)/i.test(input)) {
      try {
        statuslineMod.runHook(JSON.stringify(payload));
      } catch {
        // ignore statusline tracking errors
      }
    }
    // Live-reload check: if roles.json changed since last turn in this conversation, inject the updated summary immediately.
    const convId = String(payload.conversationId || "").trim();
    const summary = formatSessionSummary(loadConfig());
    if (convId && summary && getSeenSummary(convId) !== summary) {
      setSeenSummary(convId, summary);
      out({
        injectSteps: [{ systemMessage: { systemMessage: `[agy-roles updated] ${summary}` } }],
      });
      return;
    }
    out({});
    return;
  }

  const rest = (match[1] || "").trim();
  const tokens = rest ? rest.split(/\s+/) : [];
  const sub = (tokens[0] || "").toLowerCase();

  try {
    // Bare `/roles`, `/agy-roles:roles`, or `/roles ui` launches the 0-token popup Terminal UI.
    if (!rest || sub === "ui" || sub === "tui" || sub === "setup") {
      const res = launchTerminalPopup();
      if (res.launched) {
        respondSystem(
          [
            "Opened **`agy-roles` Terminal UI** popup (0 tokens).",
            "- `↑/↓` move role · `←/→` cycle model/thinking · `Tab` switch column · `Space` full model list · `S`/`Enter` save · `Esc` cancel.",
            "- After saving, run `/roles show` (0 tokens) to verify.",
          ].join("\n")
        );
      } else {
        respondSystem(
          `Could not auto-open a terminal window on this platform. Run interactively in your shell:\n\n\`\`\`bash\n${res.command}\n\`\`\`\n\nOr run \`/roles ask\` for the inline wizard.`
        );
      }
      return;
    }

    // Explicit `/roles ask` falls through to the skill's inline ask_question wizard.
    if (sub === "ask") {
      out({});
      return;
    }

    if (sub === "show" || sub === "status" || sub === "list") {
      const cfg = loadConfig();
      const { currentModel } = getCustomModelMap();
      respondSystem(formatRolesMarkdown(cfg, currentModel));
      return;
    }

    if (sub === "models") {
      respondSystem(await formatModelsMarkdown());
      return;
    }

    if (sub === "help" || sub === "-h" || sub === "--help") {
      respondSystem(formatHelpMarkdown());
      return;
    }

    if (sub === "prompt" || sub === "prompts") {
      const cfgPath = getConfigPath();
      const action = (tokens[1] || "show").toLowerCase();
      const subRoles = ROLE_NAMES.filter((r) => r !== "main");
      const validTargets = [...subRoles, "global"];

      if (action === "show" || action === "list") {
        const target = (tokens[2] || "").toLowerCase();
        respondSystem(formatPromptsMarkdown(cfgPath, target));
        return;
      }

      if (action === "mode") {
        const role = (tokens[2] || "").toLowerCase();
        const mode = (tokens[3] || "").toLowerCase();
        if (role === "main") {
          respondError('`main` uses `agy` built-in system prompt. Pick one of: `smart`, `fast`, `plan`, `commit`.');
          return;
        }
        if (!subRoles.includes(role) || !PROMPT_MODES.includes(mode)) {
          respondError(`Usage: \`/roles prompt mode <${subRoles.join("|")}> <${PROMPT_MODES.join("|")}>\``);
          return;
        }
        if (mode === "custom") ensurePromptFile(cfgPath, role);
        const cfg = setRolePromptMode(role, mode, { configPath: cfgPath });
        const { currentModel } = getCustomModelMap();
        respondSystem(formatRolesMarkdown(cfg, currentModel, cfgPath));
        return;
      }

      if (action === "reset") {
        const target = (tokens[2] || "all").toLowerCase();
        if (target !== "all" && !validTargets.includes(target)) {
          respondError(`Invalid prompt target "${target}". Valid: all, ${validTargets.join(", ")}`);
          return;
        }
        const removed = resetPromptFile(cfgPath, target);
        if (target === "all") {
          for (const r of subRoles) setRolePromptMode(r, "default", { configPath: cfgPath });
        } else if (subRoles.includes(target)) {
          setRolePromptMode(target, "default", { configPath: cfgPath });
        }
        respondSystem(
          removed.length
            ? `Reset custom prompt(s): ${removed.map((r) => `\`${r}\``).join(", ")}.\n\n${formatPromptsMarkdown(cfgPath)}`
            : `Prompt mode set to \`default\` for \`${target}\`.`
        );
        return;
      }

      const editTarget = action === "edit" ? (tokens[2] || "").toLowerCase() : action;
      if (editTarget === "main") {
        respondError('`main` uses `agy` built-in system prompt. Edit `smart`, `fast`, `plan`, `commit`, or `global`.');
        return;
      }
      if (!validTargets.includes(editTarget)) {
        respondError(`Usage: \`/roles prompt [show|mode|edit|reset] <${validTargets.join("|")}>\``);
        return;
      }
      const promptFile = ensurePromptFile(cfgPath, editTarget);
      if (subRoles.includes(editTarget)) {
        setRolePromptMode(editTarget, "custom", { configPath: cfgPath });
      }
      const opened = openFileInEditor(promptFile, getSettingsPath());
      respondSystem(
        opened.opened
          ? `Opened \`${editTarget}\` system prompt in \`${opened.editor}\`: \`${promptFile}\`\nSave the file to apply immediately on the next \`run_role\` call.`
          : `Prompt file ready at \`${promptFile}\`. Edit and save it to customize \`${editTarget}\`.`
      );
      return;
    }

    if (sub === "advisor") {
      const arg1 = (tokens[1] || "").toLowerCase();
      if (arg1 === "log" || arg1 === "logs") {
        const entries = readAdvisorLog(getConfigPath(), 10);
        if (entries.length === 0) {
          respondSystem("No advisor runs logged yet (`advisor.log` is empty).");
          return;
        }
        const lines = ["### Recent Advisor Runs (`advisor.log`)", ""];
        for (const e of entries) {
          if (e.raw) {
            lines.push(`- ${e.raw}`);
          } else {
            const detail = e.note || e.error || e.reason || "";
            const meta = [e.event, e.status, e.verdict, e.durationSec != null ? `${e.durationSec}s` : ""]
              .filter(Boolean)
              .join(" · ");
            lines.push(`- \`${e.ts || ""}\` [${meta}] ${detail}`);
          }
        }
        respondSystem(lines.join("\n"));
        return;
      }
      if (arg1 === "min" || arg1 === "severity") {
        const sev = (tokens[2] || "").toLowerCase();
        if (!ADVISOR_SEVERITIES.includes(sev)) {
          respondError(`Usage: \`/roles advisor min <${ADVISOR_SEVERITIES.join("|")}>\``);
          return;
        }
        const cfg = setConfigOptions({ advisorMinSeverity: sev });
        const { currentModel } = getCustomModelMap();
        respondSystem(formatRolesMarkdown(cfg, currentModel));
        return;
      }
      if (arg1 === "immune" || arg1 === "cooldown") {
        const n = Number(tokens[2]);
        if (!Number.isInteger(n) || n < 0 || n > 10) {
          respondError("Usage: `/roles advisor immune <0-10>` (turns after an interrupt where concerns stay non-interrupting; blockers exempt)");
          return;
        }
        const cfg = setConfigOptions({ advisorImmuneTurns: n });
        const { currentModel } = getCustomModelMap();
        respondSystem(formatRolesMarkdown(cfg, currentModel));
        return;
      }
      if (!ADVISOR_MODES.includes(arg1)) {
        respondError(
          `Usage: \`/roles advisor <${ADVISOR_MODES.join("|")}>\`, \`/roles advisor min <${ADVISOR_SEVERITIES.join("|")}>\`, \`/roles advisor immune <0-10>\`, or \`/roles advisor log\``
        );
        return;
      }
      const cfg = setConfigOptions({ advisorMode: arg1 });
      const { currentModel } = getCustomModelMap();
      respondSystem(formatRolesMarkdown(cfg, currentModel));
      return;
    }

    if (sub === "statusline") {
      const action = (tokens[1] || "on").toLowerCase();
      if (!["on", "off", "enable", "disable"].includes(action)) {
        respondError("Usage: `/roles statusline <on|off>`");
        return;
      }
      const settingsPath = getSettingsPath();
      let settings = {};
      if (fs.existsSync(settingsPath)) {
        settings = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
      }
      if (action === "off" || action === "disable") {
        delete settings.statusLine;
        safeWriteFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
        respondSystem(`Disabled custom \`statusLine\` in \`${settingsPath}\`. Restart \`agy\` to apply.`);
        return;
      }
      const scriptPath = path.resolve(import.meta.dirname, "statusline.js").replace(/\\/g, "/");
      const cmd = /\s/.test(scriptPath) ? `node "${scriptPath}"` : `node ${scriptPath}`;
      settings.statusLine = {
        type: "command",
        command: cmd,
        stack_with_default: true,
      };
      safeWriteFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
      respondSystem(
        `Configured \`statusLine\` in \`${settingsPath}\` → \`${cmd}\` (shows Ponytail, Caveman, Advisor & context window bar). Restart \`agy\` if status line was previously off.`
      );
      return;
    }

    if (sub === "delegation" || sub === "mode") {
      const mode = (tokens[1] || "").toLowerCase();
      if (!DELEGATION_MODES.includes(mode)) {
        respondError(`Usage: \`/roles delegation <${DELEGATION_MODES.join("|")}>\``);
        return;
      }
      const cfg = setConfigOptions({ delegation: mode });
      const { currentModel } = getCustomModelMap();
      respondSystem(formatRolesMarkdown(cfg, currentModel));
      return;
    }

    if (sub === "inherit") {
      const kind = (tokens[1] || "").toLowerCase();
      const flag = (tokens[2] || "").toLowerCase();
      if (!["rules", "skills"].includes(kind) || !["on", "off", "true", "false"].includes(flag)) {
        respondError("Usage: `/roles inherit <rules|skills> <on|off>`");
        return;
      }
      const enabled = flag === "on" || flag === "true";
      const cfg = setConfigOptions(kind === "rules" ? { inheritRules: enabled } : { inheritSkills: enabled });
      const { currentModel } = getCustomModelMap();
      respondSystem(formatRolesMarkdown(cfg, currentModel));
      return;
    }

    if (sub === "reset") {
      const target = tokens[1] || "all";
      const { config, reset } = resetRoles(target);
      const { currentModel } = getCustomModelMap();
      respondSystem(
        `Reset roles: ${reset.map((r) => `\`${r}\``).join(", ")}.\n\n${formatRolesMarkdown(config, currentModel)}`
      );
      return;
    }

    if (sub === "set") {
      const role = tokens[1];
      const modelSpec = rest.replace(/^set\s+\S+\s*/i, "").trim();
      if (!role || !modelSpec) {
        respondError("Usage: `/roles set <role> <model>[:effort][,<fallback>...]`");
        return;
      }
      const allowUnknown = /\s--force$/i.test(modelSpec);
      const cleanedSpec = modelSpec.replace(/\s--force$/i, "").trim();
      const { config, settingsSynced } = await setRoleEntries(
        { [role]: cleanedSpec },
        { allowUnknown }
      );
      const { currentModel } = getCustomModelMap();
      const notes = [];
      if (role.toLowerCase() === "main") {
        notes.push(
          settingsSynced
            ? "_Synced `main` to `settings.json` for new sessions. Run `/model` to switch the current live session immediately._"
            : "_`settings.json` already matches this `main` model._"
        );
      }
      const suffix = notes.length ? `\n\n${notes.join("\n")}` : "";
      respondSystem(`${formatRolesMarkdown(config, currentModel)}${suffix}`);
      return;
    }

    // Unknown subcommand falls through to the skill.
    out({});
  } catch (err) {
    respondError(`/roles failed: ${err.message}`);
  }
}

async function main() {
  const modeArg = process.argv.includes("--session-start")
    ? "session-start"
    : process.argv.includes("--post-invocation")
      ? "post-invocation"
      : process.argv.includes("--stop")
        ? "stop"
        : process.argv.includes("--pre-invocation")
          ? "pre-invocation"
          : "";

  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8").trim();
  } catch {
    raw = "";
  }
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    // Fail open on malformed stdin so a hook parsing glitch never blocks user turns.
    out({});
    return;
  }
  const event = modeArg || String(payload.hookEventName || "").toLowerCase();

  if (event === "session-start" || event === "sessionstart") {
    handleSessionStart(payload);
  } else if (event === "post-invocation" || event === "postinvocation") {
    const res = await runAdvisorHook(payload, { event: "post-invocation" });
    out(res || {});
  } else if (event === "stop") {
    const res = await runAdvisorStopHook(payload);
    out(res || {});
  } else {
    await handlePreInvocation(payload);
  }
}

main().catch(() => {
  out({});
});
