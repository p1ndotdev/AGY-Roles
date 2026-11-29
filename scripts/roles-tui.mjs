import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  ADVISOR_MODES,
  BUILTIN_VARIANTS,
  DELEGATION_MODES,
  NATIVE_MODELS,
  PROMPT_MODES,
  ROLE_DEFS,
  ROLE_NAMES,
  composeBuiltinModel,
  ensurePromptFile,
  getConfigPath,
  getSettingsPath,
  hasCustomPrompt,
  isNativeModel,
  listAvailableModels,
  loadConfig,
  readJsonSafe,
  resetPromptFile,
  resolveApiModelInfo,
  setConfigOptions,
  setRoleEntries,
} from "./roles-core.mjs";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  blue: "\x1b[94m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  red: "\x1b[31m",
  inverse: "\x1b[7m",
  clear: "\x1b[2J\x1b[H",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
};

const EXTERNAL_EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];

export function buildModelChoices(avail, role) {
  const choices = [];
  if (role !== "main" && role !== "advisor") {
    for (const m of NATIVE_MODELS) {
      choices.push({
        key: m.id,
        label: m.label,
        group: "Native OAuth (invoke_subagent)",
        kind: "native",
      });
    }
  }

  for (const m of avail.external || []) {
    choices.push({
      key: m.id,
      label: m.label,
      group: "External / Custom API",
      kind: "external",
    });
  }

  const baseIds =
    Array.isArray(avail.builtinBaseIds) && avail.builtinBaseIds.length > 0
      ? avail.builtinBaseIds
      : Object.keys(BUILTIN_VARIANTS);
  for (const baseId of baseIds) {
    const spec = BUILTIN_VARIANTS[baseId];
    if (!spec) continue;
    choices.push({
      key: baseId,
      label: spec.title,
      group: "Built-in Gemini",
      kind: "builtin",
      tiers: spec.tiers,
    });
  }

  if (role !== "main") {
    choices.push({
      key: "",
      label: role === "advisor" ? "(unset — fall back to smart)" : "(unset — fall back to main)",
      group: "Other",
      kind: "unset",
    });
  }

  return choices;
}

export function getThinkingChoices(choice) {
  if (!choice || choice.kind === "native" || choice.kind === "unset") {
    return ["—"];
  }
  if (choice.kind === "builtin") {
    return choice.tiers || ["high", "medium", "low"];
  }
  return EXTERNAL_EFFORTS;
}

export function stateFromConfig(config, avail, settingsPath = getSettingsPath(), configPath = getConfigPath()) {
  const rows = {};
  for (const role of ROLE_NAMES) {
    const choices = buildModelChoices(avail, role);
    const entry = config?.roles?.[role] || {};
    let rawModel = entry.model || (role === "main" ? avail.currentSettingsModel || "" : "");
    let effort = entry.effort || "";

    let choiceIdx = 0;
    if (!rawModel) {
      const unsetIdx = choices.findIndex((c) => c.kind === "unset");
      choiceIdx = unsetIdx >= 0 ? unsetIdx : 0;
    } else if (isNativeModel(rawModel)) {
      const idx = choices.findIndex((c) => c.key.toLowerCase() === rawModel.toLowerCase());
      choiceIdx = idx >= 0 ? idx : 0;
    } else {
      const { apiModel, inferredEffort } = resolveApiModelInfo(rawModel, settingsPath);
      if (!effort && inferredEffort) effort = inferredEffort;
      const byExact = choices.findIndex(
        (c) =>
          c.key.toLowerCase() === rawModel.toLowerCase() ||
          c.label.toLowerCase() === rawModel.toLowerCase()
      );
      const byBase =
        byExact >= 0
          ? byExact
          : choices.findIndex((c) => c.kind === "builtin" && c.key.toLowerCase() === apiModel.toLowerCase());
      if (byBase >= 0) {
        choiceIdx = byBase;
      } else {
        // Keep unknown/custom model string visible without losing it.
        choices.unshift({
          key: rawModel,
          label: entry.label || rawModel,
          group: "Configured",
          kind: "external",
        });
        choiceIdx = 0;
      }
    }

    const activeChoice = choices[choiceIdx];
    const thinkingChoices = getThinkingChoices(activeChoice);
    let thinkingIdx = 0;
    if (effort) {
      const tIdx = thinkingChoices.indexOf(effort.toLowerCase());
      if (tIdx >= 0) thinkingIdx = tIdx;
    }

    const rawPm = entry.promptMode || (hasCustomPrompt(configPath, role) ? "custom" : "default");
    const promptIdx = Math.max(0, PROMPT_MODES.indexOf(rawPm));

    rows[role] = {
      role,
      choices,
      choiceIdx,
      thinkingIdx,
      promptIdx,
      fallbacks: entry.fallbacks || [],
    };
  }
  return rows;
}

export function stateToUpdates(rows) {
  const updates = {};
  for (const role of ROLE_NAMES) {
    const row = rows[role];
    const choice = row.choices[row.choiceIdx];
    const thinkingChoices = getThinkingChoices(choice);
    const thinking = thinkingChoices[row.thinkingIdx] || "";
    const promptMode = PROMPT_MODES[row.promptIdx] || "default";

    if (!choice || choice.kind === "unset") {
      updates[role] = "";
      continue;
    }
    if (choice.kind === "native") {
      updates[role] = { model: choice.key, promptMode };
      continue;
    }
    if (choice.kind === "builtin") {
      const composed = composeBuiltinModel(choice.key, thinking);
      updates[role] = {
        model: composed ? composed.id : choice.key,
        effort: thinking && thinking !== "—" ? thinking : "",
        promptMode,
        fallbacks: row.fallbacks || [],
      };
      continue;
    }
    updates[role] = {
      model: choice.key,
      effort: thinking && thinking !== "default" && thinking !== "—" ? thinking : "",
      promptMode,
      fallbacks: row.fallbacks || [],
    };
  }
  return updates;
}

function pad(str, len) {
  const s = String(str || "");
  if (s.length > len) return s.slice(0, len - 1) + "…";
  return s + " ".repeat(len - s.length);
}

export function openFileInEditor(filePath, settingsPath = getSettingsPath()) {
  if (process.env.AGY_ROLES_NO_SPAWN_UI === "1") {
    return { opened: true, editor: "mock", filePath };
  }
  const settings = readJsonSafe(settingsPath, {});
  const configured = String(settings.editor || process.env.EDITOR || "").trim();

  if (configured) {
    const child = spawn(configured, [filePath], {
      detached: true,
      stdio: "ignore",
      shell: process.platform === "win32",
      windowsHide: false,
    });
    child.unref();
    return { opened: true, editor: configured, filePath };
  }

  if (process.platform === "win32") {
    const child = spawn("notepad.exe", [filePath], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return { opened: true, editor: "notepad.exe", filePath };
  }

  if (process.platform === "darwin") {
    const child = spawn("open", ["-t", filePath], { detached: true, stdio: "ignore" });
    child.unref();
    return { opened: true, editor: "open -t", filePath };
  }

  return { opened: false, editor: "", filePath };
}

function isPromptLocked(role, choice) {
  return role === "main" || !choice || choice.kind === "native" || choice.kind === "unset";
}

function renderTable(state) {
  const { rows, rowIdx, colIdx, modeLabel, configPath, options, statusMsg, statusErr } = state;
  const lines = [];
  lines.push(ANSI.clear);
  lines.push(`${ANSI.cyan}${ANSI.bold}╭──────────────────────────────────────────────────────────────────────────────╮${ANSI.reset}`);
  lines.push(`${ANSI.cyan}${ANSI.bold}│  agy-roles  ·  Model, Thinking & Prompt Setup  (0 tokens)                    │${ANSI.reset}`);
  lines.push(`${ANSI.cyan}${ANSI.bold}╰──────────────────────────────────────────────────────────────────────────────╯${ANSI.reset}`);
  const rulesTag = options.inheritRules ? `${ANSI.green}ON${ANSI.reset}` : `${ANSI.dim}OFF${ANSI.reset}`;
  const skillsTag = options.inheritSkills ? `${ANSI.green}ON${ANSI.reset}` : `${ANSI.dim}OFF${ANSI.reset}`;
  const globalPromptTag = hasCustomPrompt(configPath, "global") ? `${ANSI.magenta}custom${ANSI.reset}` : `${ANSI.dim}none${ANSI.reset}`;
  const delMode = options.delegation || "balanced";
  const delColor =
    delMode === "off"
      ? ANSI.dim
      : delMode === "always"
        ? ANSI.green
        : delMode === "eager"
          ? ANSI.yellow
          : ANSI.cyan;
  const advMode = options.advisorMode || "off";
  const advColor = advMode === "off" ? ANSI.dim : advMode === "always" ? ANSI.yellow : ANSI.green;
  lines.push(
    `  ${ANSI.dim}Mode:${ANSI.reset} ${modeLabel}  |  ${ANSI.dim}Delegation:${ANSI.reset} ${delColor}${ANSI.bold}${delMode}${ANSI.reset}  |  ${ANSI.dim}Advisor:${ANSI.reset} ${advColor}${ANSI.bold}${advMode}${ANSI.reset}`
  );
  lines.push(`  ${ANSI.dim}Inherit Rules:${ANSI.reset} ${rulesTag}  ${ANSI.dim}Skills:${ANSI.reset} ${skillsTag}  ${ANSI.dim}Global prompt:${ANSI.reset} ${globalPromptTag}`);
  lines.push("");
  lines.push(`    ${ANSI.bold}${pad("ROLE", 9)}  ${pad("MODEL", 36)}  ${pad("THINKING", 11)}  ${pad("PROMPT", 8)}${ANSI.reset}`);
  lines.push(`  ${ANSI.dim}${"─".repeat(74)}${ANSI.reset}`);

  for (let i = 0; i < ROLE_NAMES.length; i++) {
    const role = ROLE_NAMES[i];
    const row = rows[role];
    const choice = row.choices[row.choiceIdx];
    const thinkingChoices = getThinkingChoices(choice);
    const thinking = thinkingChoices[row.thinkingIdx] || "—";
    const isRow = i === rowIdx;

    const pointer = isRow ? `${ANSI.cyan}▸${ANSI.reset}` : " ";
    const roleText = isRow
      ? `${ANSI.bold}${ANSI.cyan}${pad(role, 9)}${ANSI.reset}`
      : role === "main"
        ? `${ANSI.bold}${ANSI.blue}${pad(role, 9)}${ANSI.reset}`
        : pad(role, 9);

    const modelRaw = pad(choice.label, 34);
    const modelTag =
      role === "main"
        ? `${ANSI.bold}${ANSI.blue}`
        : choice.kind === "native"
          ? ANSI.green
          : choice.kind === "external"
            ? ANSI.magenta
            : choice.kind === "unset"
              ? ANSI.dim
              : "";

    const modelCell =
      isRow && colIdx === 0
        ? `${ANSI.inverse} ${modelRaw} ${ANSI.reset}`
        : `${modelTag}[${modelRaw}]${ANSI.reset}`;

    const thinkRaw = pad(thinking, 9);
    const thinkCell =
      isRow && colIdx === 1
        ? `${ANSI.inverse} ${thinkRaw} ${ANSI.reset}`
        : `${choice.kind === "native" || choice.kind === "unset" ? ANSI.dim : ANSI.yellow}[${thinkRaw}]${ANSI.reset}`;

    const promptLocked = isPromptLocked(role, choice);
    const pm = promptLocked ? (choice.kind === "unset" ? "—" : "— (agy)") : PROMPT_MODES[row.promptIdx] || "default";
    const promptRaw = pad(pm, 7);
    const promptColor = promptLocked
      ? ANSI.dim
      : pm === "agy"
        ? ANSI.cyan
        : pm === "custom"
          ? ANSI.magenta
          : ANSI.dim;
    const promptCell =
      isRow && colIdx === 2
        ? `${ANSI.inverse} ${promptRaw} ${ANSI.reset}`
        : `${promptColor}[${promptRaw}]${ANSI.reset}`;

    lines.push(`  ${pointer} ${roleText}  ${modelCell}  ${thinkCell}  ${promptCell}`);
  }

  const activeRole = ROLE_NAMES[rowIdx];
  const activeChoice = rows[activeRole].choices[rows[activeRole].choiceIdx];
  lines.push("");
  const activeType = activeRole === "main" ? "Primary session (agy native)" : activeChoice.group;
  lines.push(`  ${ANSI.dim}Role:${ANSI.reset} ${ROLE_DEFS[activeRole].description}`);
  lines.push(`  ${ANSI.dim}Type:${ANSI.reset} ${activeType}  |  ${ANSI.dim}Prompt modes:${ANSI.reset} default / agy / custom`);
  lines.push("");
  lines.push(
    `  ${ANSI.dim}↑/↓ Move  ←/→ Cycle  Tab Model/Think/Prompt  Space List  P Edit custom  G Global  R Reset${ANSI.reset}`
  );
  lines.push(
    `  ${ANSI.dim}D Delegation  A Advisor (off/edits/always)  I Inherit  X Clear  S/Enter Save  Esc/Q Cancel${ANSI.reset}`
  );
  if (statusMsg) lines.push("", `  ${ANSI.green}${ANSI.bold}${statusMsg}${ANSI.reset}`);
  if (statusErr) lines.push("", `  ${ANSI.red}${ANSI.bold}${statusErr}${ANSI.reset}`);

  process.stdout.write(lines.join("\n") + "\n");
}

function renderPicker(state) {
  const { rows, rowIdx, pickerIdx } = state;
  const role = ROLE_NAMES[rowIdx];
  const choices = rows[role].choices;

  const lines = [];
  lines.push(ANSI.clear);
  lines.push(`${ANSI.cyan}${ANSI.bold}╭────────────────────────────────────────────────────────────────────────╮${ANSI.reset}`);
  lines.push(`${ANSI.cyan}${ANSI.bold}│  Select model for role: ${pad(role, 46)} │${ANSI.reset}`);
  lines.push(`${ANSI.cyan}${ANSI.bold}╰────────────────────────────────────────────────────────────────────────╯${ANSI.reset}`);
  lines.push("");

  const maxVisible = 16;
  let start = Math.max(0, pickerIdx - Math.floor(maxVisible / 2));
  if (start + maxVisible > choices.length) start = Math.max(0, choices.length - maxVisible);
  const end = Math.min(choices.length, start + maxVisible);

  let lastGroup = "";
  for (let i = start; i < end; i++) {
    const c = choices[i];
    if (c.group !== lastGroup) {
      lastGroup = c.group;
      lines.push(`  ${ANSI.dim}── ${c.group} ──${ANSI.reset}`);
    }
    const selected = i === pickerIdx;
    const label = pad(c.label, 52);
    if (selected) {
      lines.push(`  ${ANSI.cyan}▸${ANSI.reset} ${ANSI.inverse} ${label} ${ANSI.reset}`);
    } else {
      lines.push(`    ${label}`);
    }
  }

  lines.push("");
  lines.push(`  ${ANSI.dim}↑/↓ Navigate   Enter/Space Choose   Esc/Q Back${ANSI.reset}`);
  process.stdout.write(lines.join("\n") + "\n");
}

function clampThinking(row) {
  const choice = row.choices[row.choiceIdx];
  const thinkingChoices = getThinkingChoices(choice);
  if (row.thinkingIdx >= thinkingChoices.length) row.thinkingIdx = 0;
}

export async function runTui({
  configPath = getConfigPath(),
  settingsPath = getSettingsPath(),
} = {}) {
  if (!process.stdin.isTTY) {
    process.stderr.write("roles-tui requires an interactive TTY.\n");
    process.exit(1);
  }

  process.stdout.write(`${ANSI.clear}${ANSI.dim}Loading models...${ANSI.reset}\n`);
  const avail = await listAvailableModels({ settingsPath });
  const config = loadConfig(configPath);
  const rows = stateFromConfig(config, avail, settingsPath, configPath);

  const state = {
    rows,
    rowIdx: 0,
    colIdx: 0,
    view: "table",
    pickerIdx: 0,
    options: {
      inheritRules: config.options?.inheritRules !== false,
      inheritSkills: config.options?.inheritSkills !== false,
      delegation: config.options?.delegation || "balanced",
      advisorMode: config.options?.advisorMode || "off",
      advisorMinSeverity: config.options?.advisorMinSeverity || "concern",
    },
    modeLabel: avail.apiConfigured ? "Native OAuth + External API" : "Native OAuth (no API key)",
    configPath,
    statusMsg: "",
    statusErr: "",
  };

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write(ANSI.hideCursor);

  const cleanup = () => {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    try {
      process.stdin.pause();
    } catch {
      // ignore
    }
    process.stdout.write(ANSI.showCursor);
  };

  const render = () => {
    if (state.view === "picker") renderPicker(state);
    else renderTable(state);
  };

  render();

  await new Promise((resolve) => {
    const finish = () => {
      process.stdin.off("keypress", onKey);
      cleanup();
      resolve();
    };

    const saveAndExit = async () => {
      try {
        const updates = stateToUpdates(state.rows);
        setConfigOptions(state.options, { configPath });
        const { settingsSynced } = await setRoleEntries(updates, {
          configPath,
          settingsPath,
          models: avail.models,
          allowUnknown: true,
        });
        state.statusErr = "";
        state.statusMsg = settingsSynced
          ? "Saved roles.json & synced main to settings.json! Closing..."
          : "Saved roles.json! Closing...";
        render();
        setTimeout(finish, 450);
      } catch (err) {
        state.statusErr = `Save failed: ${err?.message || err}`;
        render();
      }
    };

    const onKey = (str, key = {}) => {
      if (key.ctrl && key.name === "c") {
        finish();
        return;
      }

      state.statusMsg = "";
      state.statusErr = "";
      const role = ROLE_NAMES[state.rowIdx];
      const row = state.rows[role];

      if (state.view === "picker") {
        if (key.name === "escape" || key.name === "q") {
          state.view = "table";
          render();
          return;
        }
        if (key.name === "up" || key.name === "k") {
          state.pickerIdx = (state.pickerIdx - 1 + row.choices.length) % row.choices.length;
          render();
          return;
        }
        if (key.name === "down" || key.name === "j") {
          state.pickerIdx = (state.pickerIdx + 1) % row.choices.length;
          render();
          return;
        }
        if (key.name === "return" || key.name === "space") {
          row.choiceIdx = state.pickerIdx;
          clampThinking(row);
          state.view = "table";
          render();
          return;
        }
        return;
      }

      // Main table view
      if (key.name === "escape" || key.name === "q") {
        finish();
        return;
      }
      if (key.name === "up" || key.name === "k") {
        state.rowIdx = (state.rowIdx - 1 + ROLE_NAMES.length) % ROLE_NAMES.length;
        render();
        return;
      }
      if (key.name === "down" || key.name === "j") {
        state.rowIdx = (state.rowIdx + 1) % ROLE_NAMES.length;
        render();
        return;
      }
      if (key.name === "tab") {
        state.colIdx = (state.colIdx + 1) % 3;
        render();
        return;
      }
      if (key.name === "left" || key.name === "h" || key.name === "right" || key.name === "l") {
        const delta = key.name === "left" || key.name === "h" ? -1 : 1;
        if (state.colIdx === 0) {
          row.choiceIdx = (row.choiceIdx + delta + row.choices.length) % row.choices.length;
          clampThinking(row);
        } else if (state.colIdx === 1) {
          const tChoices = getThinkingChoices(row.choices[row.choiceIdx]);
          row.thinkingIdx = (row.thinkingIdx + delta + tChoices.length) % tChoices.length;
        } else {
          const active = row.choices[row.choiceIdx];
          if (isPromptLocked(role, active)) {
            state.statusMsg = `${role} uses agy's built-in prompt (not editable here).`;
          } else {
            row.promptIdx = (row.promptIdx + delta + PROMPT_MODES.length) % PROMPT_MODES.length;
          }
        }
        render();
        return;
      }
      if (key.name === "space" || key.name === "m") {
        state.pickerIdx = row.choiceIdx;
        state.view = "picker";
        render();
        return;
      }
      if (key.name === "p" || key.name === "g") {
        const targetRole = key.name === "g" ? "global" : role;
        if (targetRole !== "global" && isPromptLocked(role, row.choices[row.choiceIdx])) {
          state.statusMsg = `${role} uses agy's built-in prompt. Edit smart/fast/plan/commit or press G for global.`;
          render();
          return;
        }
        const promptFile = ensurePromptFile(configPath, targetRole);
        if (targetRole !== "global") {
          row.promptIdx = PROMPT_MODES.indexOf("custom");
        }
        const res = openFileInEditor(promptFile, settingsPath);
        state.statusMsg = res.opened
          ? `Opened ${targetRole}.md in ${res.editor} (press S/Enter to save mode=custom).`
          : `Prompt file ready: ${promptFile}`;
        render();
        return;
      }
      if (key.name === "r") {
        if (isPromptLocked(role, row.choices[row.choiceIdx])) {
          state.statusMsg = `${role} uses agy's built-in prompt.`;
          render();
          return;
        }
        const removed = resetPromptFile(configPath, role);
        row.promptIdx = 0;
        state.statusMsg = removed.length
          ? `Reset ${role} prompt back to default.`
          : `${role} prompt mode set to default.`;
        render();
        return;
      }
      if (key.name === "d") {
        const curIdx = DELEGATION_MODES.indexOf(state.options.delegation || "balanced");
        const nextMode = DELEGATION_MODES[(curIdx + 1) % DELEGATION_MODES.length];
        state.options = { ...state.options, delegation: nextMode };
        state.statusMsg = `Delegation -> ${nextMode} (press S/Enter to save & apply live)`;
        render();
        return;
      }
      if (key.name === "a") {
        const curIdx = ADVISOR_MODES.indexOf(state.options.advisorMode || "off");
        const nextMode = ADVISOR_MODES[(curIdx + 1) % ADVISOR_MODES.length];
        state.options = { ...state.options, advisorMode: nextMode };
        state.statusMsg = `Advisor -> ${nextMode} (min=${state.options.advisorMinSeverity}; press S/Enter to save)`;
        render();
        return;
      }
      if (key.name === "i") {
        const { inheritRules: rOn, inheritSkills: sOn } = state.options;
        if (rOn && sOn) state.options = { ...state.options, inheritRules: true, inheritSkills: false };
        else if (rOn && !sOn) state.options = { ...state.options, inheritRules: false, inheritSkills: true };
        else if (!rOn && sOn) state.options = { ...state.options, inheritRules: false, inheritSkills: false };
        else state.options = { ...state.options, inheritRules: true, inheritSkills: true };
        state.statusMsg = `Inherit -> Rules: ${state.options.inheritRules ? "ON" : "OFF"}, Skills: ${state.options.inheritSkills ? "ON" : "OFF"} (press S/Enter to save)`;
        render();
        return;
      }
      if (key.name === "x" || key.name === "delete" || key.name === "backspace") {
        const unsetIdx = row.choices.findIndex((c) => c.kind === "unset");
        if (unsetIdx >= 0) {
          row.choiceIdx = unsetIdx;
          row.thinkingIdx = 0;
          render();
        }
        return;
      }
      if (key.name === "s" || key.name === "return") {
        saveAndExit();
      }
    };

    process.stdin.on("keypress", onKey);
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (isMain) {
  runTui()
    .then(() => process.exit(0))
    .catch((err) => {
      process.stderr.write(`agy-roles TUI error: ${err?.message || err}\n`);
      process.exit(1);
    });
}
