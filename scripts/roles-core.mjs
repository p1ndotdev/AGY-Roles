import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  AGY_DEFAULT_PROMPT,
  DEFAULT_ROLE_PROMPTS,
  PROMPT_MODES,
  clearContextCache,
  discoverSkills,
  ensurePromptFile,
  formatSkillsCatalog,
  getPromptFilePath,
  getPromptsDir,
  hasCustomPrompt,
  loadInheritedRules,
  loadRolePrompt,
  resetPromptFile,
} from "./context-loader.mjs";
import { executeWorkerTool, getToolDeclarations } from "./worker-tools.mjs";

export {
  AGY_DEFAULT_PROMPT,
  DEFAULT_ROLE_PROMPTS,
  PROMPT_MODES,
  clearContextCache,
  discoverSkills,
  ensurePromptFile,
  getPromptFilePath,
  getPromptsDir,
  hasCustomPrompt,
  loadInheritedRules,
  loadRolePrompt,
  resetPromptFile,
};

export const ROLE_NAMES = ["main", "smart", "fast", "plan", "commit", "advisor"];

export const ADVISOR_MODES = ["off", "edits", "always"];
export const ADVISOR_SEVERITIES = ["nit", "concern", "blocker"];
export const DELEGATION_MODES = ["off", "balanced", "eager", "always"];

export const DELEGATION_DIRECTIVES = {
  off: "Delegation=off: Do work directly in the main session; do NOT delegate to other roles unless the user explicitly asks.",
  balanced:
    "Delegation=balanced: Delegate specialized or multi-file work (broad search/tests -> fast, deep debug/review -> smart, specs -> plan, commits -> commit); keep quick 1-2 step edits inline.",
  eager:
    "Delegation=eager: Subagent-first (omp eager-task style). Settle top-level scope/contracts yourself, then proactively fan out independent exploration, edits, tests, and reviews in parallel to configured roles. Work alone only for single-file edits <30 lines, direct Q&A, or a single trivial command.",
  always:
    "Delegation=always: Pure orchestrator mode. Keep main focused on scoping, coordinating, verifying, and synthesizing; delegate virtually all codebase reading, edits, planning, reviews, and commits to configured roles (only answer trivial pure-text questions inline).",
};

export const ROLE_DEFS = {
  main: {
    label: "Main (Orchestrator)",
    description: "Default primary session model (also synced to settings.json for new sessions)",
  },
  smart: {
    label: "Smart subagent",
    description: "Deep reasoning, hard debugging, architecture, and code review",
  },
  fast: {
    label: "Fast subagent",
    description: "Quick codebase search, summarization, tests, and small routine edits",
  },
  plan: {
    label: "Planner",
    description: "Implementation planning, specs, and task breakdown before editing",
  },
  commit: {
    label: "Commit",
    description: "Commit messages, changelogs, and PR summaries",
  },
  advisor: {
    label: "Advisor (Stop reviewer)",
    description: "Independent reviewer watching finished turns for bugs or missed requirements (falls back to smart)",
  },
};

export const NATIVE_MODELS = [
  { id: "native:pro", label: "Native Subagent: pro", apiModel: "", tier: "pro", source: "native" },
  { id: "native:flash", label: "Native Subagent: flash", apiModel: "", tier: "flash", source: "native" },
  { id: "native:flash_lite", label: "Native Subagent: flash_lite", apiModel: "", tier: "flash_lite", source: "native" },
  { id: "native:inherit", label: "Native Subagent: inherit", apiModel: "", tier: "inherit", source: "native" },
];

export function isNativeModel(modelOrId) {
  return /^native:(pro|flash|flash_lite|inherit)$/i.test(String(modelOrId || "").trim());
}

export function getNativeTier(modelOrId) {
  const m = String(modelOrId || "").trim().match(/^native:(pro|flash|flash_lite|inherit)$/i);
  return m ? m[1].toLowerCase() : "";
}

// Built-in Gemini base models and the label/effort variants Antigravity CLI recognizes in settings.json.
export const BUILTIN_VARIANTS = {
  "gemini-4-neon": { title: "Gemini 4 Neon", tiers: ["high", "xhigh", "medium", "low"] },
  "gemini-4-carbon": { title: "Gemini 4 Carbon", tiers: ["high", "medium", "low"] },
  "gemini-4-hydrogen": { title: "Gemini 4 Hydrogen", tiers: ["high", "xhigh", "medium", "low"] },
  "gemini-4-argon": { title: "Gemini 4 Argon", tiers: ["high", "medium", "low"] },
  "gemini-3.8-flash": { title: "Gemini 3.8 Flash", tiers: ["high", "medium", "low"] },
  "gemini-3.7-flash": { title: "Gemini 3.7 Flash", tiers: ["high", "medium", "low"] },
  "gemini-3.6-flash": { title: "Gemini 3.6 Flash", tiers: ["high", "medium", "low"] },
  "gemini-3.1-pro": { title: "Gemini 3.1 Pro", tiers: ["high", "low"] },
};

export const TIER_LABEL = {
  high: "High",
  xhigh: "XHigh",
  medium: "Medium",
  low: "Low",
  max: "Max",
};

export function composeBuiltinModel(baseId, effort) {
  const spec = BUILTIN_VARIANTS[baseId];
  if (!spec) return null;
  const eff = String(effort || "").toLowerCase();
  const tier = spec.tiers.includes(eff) ? eff : spec.tiers[0];
  return {
    id: `${baseId}-${tier}`,
    label: `${spec.title} (${TIER_LABEL[tier]})`,
    apiModel: baseId,
    tier,
    effort: eff && eff !== tier ? eff : tier,
  };
}

export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const EFFORT_THINKING_BUDGET = {
  low: 1024,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 65536,
};

const MUTATING_TOOLS = new Set(["edit_file", "write_file", "run_command"]);
const envCache = new Map();

export function getEnv(name) {
  if (process.env[name]) return process.env[name];
  if (envCache.has(name)) return envCache.get(name);
  if (process.platform !== "win32") {
    envCache.set(name, "");
    return "";
  }
  let val = "";
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Environment", "/v", name], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = out.match(new RegExp(`${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)`));
    val = m ? m[1].trim() : "";
  } catch {
    val = "";
  }
  envCache.set(name, val);
  return val;
}

export function getConfigPath() {
  if (process.env.AGY_ROLES_CONFIG) return process.env.AGY_ROLES_CONFIG;
  if (process.env.PLUGIN_DATA) return path.join(process.env.PLUGIN_DATA, "roles.json");
  return path.join(os.homedir(), ".gemini", "config", "agy-roles.json");
}

export function getSessionsDir(configPath = getConfigPath()) {
  return path.join(path.dirname(configPath), "sessions");
}

export function getSettingsPath() {
  if (process.env.AGY_SETTINGS_PATH) return process.env.AGY_SETTINGS_PATH;
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

export function safeWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
      // Windows file watchers / running agy can hold settings.json against atomic rename.
      fs.writeFileSync(filePath, content, "utf8");
    } else {
      throw err;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

export function emptyConfig() {
  const roles = {};
  for (const r of ROLE_NAMES) {
    roles[r] = { model: "", label: "", effort: "", promptMode: "default", fallbacks: [] };
  }
  return {
    version: 1,
    options: {
      inheritRules: true,
      inheritSkills: true,
      delegation: "balanced",
      advisorMode: "off",
      advisorMinSeverity: "concern",
      advisorImmuneTurns: 3,
    },
    roles,
  };
}

export function normalizeEntry(entry) {
  if (!entry) return { model: "", label: "", effort: "", promptMode: "default", fallbacks: [] };
  if (typeof entry === "string") {
    const parsed = parseModelSpec(entry);
    return {
      model: parsed.model,
      label: parsed.model,
      effort: parsed.effort,
      promptMode: "default",
      fallbacks: parsed.fallbacks,
    };
  }
  const rawPromptMode = String(entry.promptMode || "default").toLowerCase();
  return {
    model: String(entry.model || "").trim(),
    label: String(entry.label || entry.model || "").trim(),
    effort: VALID_EFFORTS.has(String(entry.effort || "").toLowerCase())
      ? String(entry.effort).toLowerCase()
      : "",
    promptMode: PROMPT_MODES.includes(rawPromptMode) ? rawPromptMode : "default",
    fallbacks: Array.isArray(entry.fallbacks)
      ? entry.fallbacks
          .map((f) => {
            if (typeof f === "string") {
              const p = splitEffort(f);
              return p.model ? { model: p.model, effort: p.effort } : null;
            }
            if (f && f.model) {
              return {
                model: String(f.model).trim(),
                effort: VALID_EFFORTS.has(String(f.effort || "").toLowerCase())
                  ? String(f.effort).toLowerCase()
                  : "",
              };
            }
            return null;
          })
          .filter(Boolean)
      : [],
  };
}

export function loadConfig(configPath = getConfigPath()) {
  const base = emptyConfig();
  const raw = readJsonSafe(configPath, null);
  if (!raw || typeof raw !== "object") return base;
  if (raw.options && typeof raw.options === "object") {
    if (typeof raw.options.inheritRules === "boolean") base.options.inheritRules = raw.options.inheritRules;
    if (typeof raw.options.inheritSkills === "boolean") base.options.inheritSkills = raw.options.inheritSkills;
    const d = String(raw.options.delegation || "").toLowerCase();
    if (DELEGATION_MODES.includes(d)) base.options.delegation = d;
    const am = String(raw.options.advisorMode || "").toLowerCase();
    if (ADVISOR_MODES.includes(am)) base.options.advisorMode = am;
    const as = String(raw.options.advisorMinSeverity || "").toLowerCase();
    if (ADVISOR_SEVERITIES.includes(as)) base.options.advisorMinSeverity = as;
    if (typeof raw.options.advisorImmuneTurns === "number" && Number.isFinite(raw.options.advisorImmuneTurns)) {
      base.options.advisorImmuneTurns = Math.max(0, Math.min(10, Math.trunc(raw.options.advisorImmuneTurns)));
    }
  }
  const srcRoles = raw.roles && typeof raw.roles === "object" ? raw.roles : {};
  for (const r of ROLE_NAMES) {
    if (srcRoles[r]) base.roles[r] = normalizeEntry(srcRoles[r]);
  }
  return base;
}

export function saveConfig(config, configPath = getConfigPath()) {
  const out = emptyConfig();
  if (config?.options && typeof config.options === "object") {
    if (typeof config.options.inheritRules === "boolean") out.options.inheritRules = config.options.inheritRules;
    if (typeof config.options.inheritSkills === "boolean") out.options.inheritSkills = config.options.inheritSkills;
    const d = String(config.options.delegation || "").toLowerCase();
    if (DELEGATION_MODES.includes(d)) out.options.delegation = d;
    const am = String(config.options.advisorMode || "").toLowerCase();
    if (ADVISOR_MODES.includes(am)) out.options.advisorMode = am;
    const as = String(config.options.advisorMinSeverity || "").toLowerCase();
    if (ADVISOR_SEVERITIES.includes(as)) out.options.advisorMinSeverity = as;
    if (typeof config.options.advisorImmuneTurns === "number" && Number.isFinite(config.options.advisorImmuneTurns)) {
      out.options.advisorImmuneTurns = Math.max(0, Math.min(10, Math.trunc(config.options.advisorImmuneTurns)));
    }
  }
  for (const r of ROLE_NAMES) {
    out.roles[r] = normalizeEntry(config?.roles?.[r]);
  }
  safeWriteFile(configPath, JSON.stringify(out, null, 2) + "\n");
  return out;
}

export function setConfigOptions(opts, { configPath = getConfigPath() } = {}) {
  const cfg = loadConfig(configPath);
  if (typeof opts?.inheritRules === "boolean") cfg.options.inheritRules = opts.inheritRules;
  if (typeof opts?.inheritSkills === "boolean") cfg.options.inheritSkills = opts.inheritSkills;
  if (opts?.delegation !== undefined) {
    const d = String(opts.delegation).trim().toLowerCase();
    if (!DELEGATION_MODES.includes(d)) {
      throw new Error(`Invalid delegation mode "${opts.delegation}". Valid: ${DELEGATION_MODES.join(", ")}`);
    }
    cfg.options.delegation = d;
  }
  if (opts?.advisorMode !== undefined) {
    const am = String(opts.advisorMode).trim().toLowerCase();
    if (!ADVISOR_MODES.includes(am)) {
      throw new Error(`Invalid advisor mode "${opts.advisorMode}". Valid: ${ADVISOR_MODES.join(", ")}`);
    }
    cfg.options.advisorMode = am;
  }
  if (opts?.advisorMinSeverity !== undefined) {
    const as = String(opts.advisorMinSeverity).trim().toLowerCase();
    if (!ADVISOR_SEVERITIES.includes(as)) {
      throw new Error(`Invalid advisor severity "${opts.advisorMinSeverity}". Valid: ${ADVISOR_SEVERITIES.join(", ")}`);
    }
    cfg.options.advisorMinSeverity = as;
  }
  if (opts?.advisorImmuneTurns !== undefined) {
    const n = Number(opts.advisorImmuneTurns);
    if (!Number.isInteger(n) || n < 0 || n > 10) {
      throw new Error(`Invalid advisorImmuneTurns "${opts.advisorImmuneTurns}". Valid: integer 0-10`);
    }
    cfg.options.advisorImmuneTurns = n;
  }
  return saveConfig(cfg, configPath);
}

export function splitEffort(rawSpec) {
  const text = String(rawSpec || "").trim();
  if (!text) return { model: "", effort: "" };
  // Only strip trailing :effort when it is a valid effort keyword so labels like "HAPI: Claude..." stay intact.
  const match = text.match(/^(.*):(low|medium|high|xhigh|max)$/i);
  if (match && match[1].trim()) {
    return { model: match[1].trim(), effort: match[2].toLowerCase() };
  }
  return { model: text, effort: "" };
}

export function parseModelSpec(rawSpec) {
  const parts = String(rawSpec || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return { model: "", effort: "", fallbacks: [] };
  const primary = splitEffort(parts[0]);
  const fallbacks = parts
    .slice(1)
    .map((p) => splitEffort(p))
    .filter((f) => f.model);
  return { model: primary.model, effort: primary.effort, fallbacks };
}

export function getCustomModelMap(settingsPath = getSettingsPath()) {
  const settings = readJsonSafe(settingsPath, {});
  const customMap = settings?.customModelsConfig?.customModels || {};
  const byLabel = new Map();
  const byApiModel = new Map();
  const entries = [];

  for (const [key, entry] of Object.entries(customMap)) {
    if (!entry || typeof entry !== "object") continue;
    const label = String(entry.label || key).trim();
    const apiModel = String(entry.modelName || "")
      .replace(/^gemini-api:\/\//i, "")
      .trim();
    if (!label) continue;
    const item = { key, id: label, label, apiModel: apiModel || label, source: "external" };
    entries.push(item);
    byLabel.set(label.toLowerCase(), item);
    if (apiModel) byApiModel.set(apiModel.toLowerCase(), item);
  }

  return {
    entries,
    byLabel,
    byApiModel,
    currentModel: String(settings?.model || "").trim(),
  };
}

function isChatApiModel(m, id) {
  if (!id) return false;
  if (Array.isArray(m?.supportedOutputModalities) && m.supportedOutputModalities.includes("image")) return false;
  if (Array.isArray(m?.supportedGenerationMethods) && !m.supportedGenerationMethods.includes("generateContent")) return false;
  return !/(^|[-_])(image|imagen|embedding|tts|veo)($|[-_])/i.test(id);
}

function expandBuiltinVariants(baseIds) {
  const out = [];
  for (const baseId of baseIds) {
    const spec = BUILTIN_VARIANTS[baseId];
    if (!spec) continue;
    for (const tier of spec.tiers) {
      out.push({
        id: `${baseId}-${tier}`,
        label: `${spec.title} (${TIER_LABEL[tier]})`,
        apiModel: baseId,
        source: "builtin",
      });
    }
  }
  return out;
}

export async function listAvailableModels({
  settingsPath = getSettingsPath(),
  baseUrl = getEnv("GOOGLE_GEMINI_BASE_URL"),
  apiKey = getEnv("GEMINI_API_KEY"),
  fetchImpl = globalThis.fetch,
} = {}) {
  const custom = getCustomModelMap(settingsPath);
  const apiConfigured = Boolean(baseUrl && apiKey);
  const external = [...custom.entries];
  const seenExternalApi = new Set(external.map((e) => e.apiModel.toLowerCase()));
  let builtinBaseIds = [];
  let warning = "";

  if (apiConfigured && typeof fetchImpl === "function") {
    try {
      const endpoint = baseUrl.replace(/\/+$/, "") + "/v1beta/models";
      const res = await fetchImpl(endpoint, {
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const apiModels = Array.isArray(data?.models) ? data.models : [];

      for (const m of apiModels) {
        const apiId = String(m?.name || "").replace(/^models\//, "").trim();
        if (!isChatApiModel(m, apiId)) continue;
        if (BUILTIN_VARIANTS[apiId]) {
          builtinBaseIds.push(apiId);
        } else if (!seenExternalApi.has(apiId.toLowerCase())) {
          const label = String(m?.displayName || m?.description || apiId).trim();
          external.push({ id: apiId, label, apiModel: apiId, source: "external" });
          seenExternalApi.add(apiId.toLowerCase());
        }
      }
    } catch (err) {
      warning = `Could not fetch ${baseUrl}/v1beta/models (${err?.message || "unknown error"}); showing local settings models.`;
    }
  } else if (!apiConfigured) {
    warning = "GOOGLE_GEMINI_BASE_URL or GEMINI_API_KEY is not set; showing local settings & built-in catalog.";
  }

  if (builtinBaseIds.length === 0) {
    builtinBaseIds = Object.keys(BUILTIN_VARIANTS);
  } else {
    // Stable order matching BUILTIN_VARIANTS priority.
    const found = new Set(builtinBaseIds);
    builtinBaseIds = Object.keys(BUILTIN_VARIANTS).filter((id) => found.has(id));
  }

  const builtin = expandBuiltinVariants(builtinBaseIds);
  const native = [...NATIVE_MODELS];
  const models = [...native, ...external, ...builtin];

  return {
    models,
    native,
    external,
    builtin,
    builtinBaseIds,
    currentSettingsModel: custom.currentModel,
    apiConfigured,
    warning,
  };
}

export function resolveModelName(input, models = []) {
  const q = String(input || "").trim();
  if (!q) return { id: "", label: "", apiModel: "", matched: false };
  if (!models || models.length === 0) return { id: q, label: q, apiModel: q, matched: false };

  const lower = q.toLowerCase();
  const nativeExact = NATIVE_MODELS.find(
    (m) => m.id === lower || m.label.toLowerCase() === lower
  );
  if (nativeExact) {
    return { id: nativeExact.id, label: nativeExact.label, apiModel: "", source: "native", matched: true };
  }

  // Allow shorthand base built-in IDs like "gemini-4-neon" -> default first tier ("gemini-4-neon-high").
  if (BUILTIN_VARIANTS[lower]) {
    const composed = composeBuiltinModel(lower, "");
    return { id: composed.id, label: composed.label, apiModel: lower, source: "builtin", matched: true };
  }

  const exact = models.find(
    (m) =>
      m.id.toLowerCase() === lower ||
      m.label.toLowerCase() === lower ||
      (m.apiModel && m.apiModel.toLowerCase() === lower)
  );
  if (exact) {
    return { id: exact.id, label: exact.label, apiModel: exact.apiModel || exact.id, source: exact.source, matched: true };
  }

  const partial = models.filter(
    (m) =>
      m.id.toLowerCase().includes(lower) ||
      m.label.toLowerCase().includes(lower) ||
      (m.apiModel && m.apiModel.toLowerCase().includes(lower))
  );
  if (partial.length === 1) {
    const p = partial[0];
    return { id: p.id, label: p.label, apiModel: p.apiModel || p.id, source: p.source, matched: true };
  }
  if (partial.length > 1) {
    return {
      error: `Ambiguous model "${q}". Matches: ${partial.slice(0, 8).map((m) => `\`${m.id}\``).join(", ")}`,
      candidates: partial,
    };
  }
  return {
    error: `Unknown model "${q}". Run \`/roles models\` to see available models.`,
    candidates: [],
  };
}

export function resolveApiModelInfo(modelOrLabel, settingsPath = getSettingsPath()) {
  const raw = String(modelOrLabel || "").trim();
  if (!raw) return { apiModel: "", inferredEffort: "" };
  const lower = raw.toLowerCase();
  const custom = getCustomModelMap(settingsPath);
  if (custom.byLabel.has(lower)) return { apiModel: custom.byLabel.get(lower).apiModel, inferredEffort: "" };
  if (custom.byApiModel.has(lower)) return { apiModel: custom.byApiModel.get(lower).apiModel, inferredEffort: "" };

  // Match built-in labels like "Gemini 4 Hydrogen (High)" or IDs like "gemini-4-hydrogen-high".
  for (const [baseId, spec] of Object.entries(BUILTIN_VARIANTS)) {
    if (lower === baseId) return { apiModel: baseId, inferredEffort: "" };
    for (const tier of spec.tiers) {
      if (lower === `${baseId}-${tier}` || lower === `${spec.title} (${TIER_LABEL[tier]})`.toLowerCase()) {
        return { apiModel: baseId, inferredEffort: tier };
      }
    }
  }

  return { apiModel: raw.replace(/^models\//, ""), inferredEffort: "" };
}

export function resolveApiModelId(modelOrLabel, settingsPath = getSettingsPath()) {
  return resolveApiModelInfo(modelOrLabel, settingsPath).apiModel;
}

export function syncMainToSettings(modelLabel, settingsPath = getSettingsPath()) {
  if (!modelLabel) return false;
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    // Parse strictly so a half-written or invalid settings.json is never silently wiped.
    const raw = fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
    settings = JSON.parse(raw);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error(`Invalid settings.json format at ${settingsPath}; refusing to overwrite.`);
    }
  }
  if (settings.model === modelLabel) return false;
  settings.model = modelLabel;
  safeWriteFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  return true;
}

export async function setRoleEntries(
  updates,
  {
    configPath = getConfigPath(),
    settingsPath = getSettingsPath(),
    models = null,
    allowUnknown = false,
    baseUrl = getEnv("GOOGLE_GEMINI_BASE_URL"),
    apiKey = getEnv("GEMINI_API_KEY"),
    fetchImpl = globalThis.fetch,
  } = {}
) {
  const available = Array.isArray(models)
    ? models
    : (await listAvailableModels({ settingsPath, baseUrl, apiKey, fetchImpl })).models;

  const config = loadConfig(configPath);
  const changed = [];
  let settingsSynced = false;

  for (const [rawRole, rawValue] of Object.entries(updates || {})) {
    const role = String(rawRole || "").trim().toLowerCase();
    if (!ROLE_NAMES.includes(role)) {
      throw new Error(`Invalid role "${rawRole}". Valid roles: ${ROLE_NAMES.join(", ")}`);
    }

    if (rawValue === null || rawValue === "" || rawValue === "none" || rawValue === "unset") {
      config.roles[role] = {
        model: "",
        label: "",
        effort: "",
        promptMode: config.roles[role]?.promptMode || "default",
        fallbacks: [],
      };
      changed.push({ role, cleared: true });
      continue;
    }

    let primaryRaw = "";
    let effort = "";
    let promptMode = config.roles[role]?.promptMode || "default";
    let fallbacksRaw = [];

    if (typeof rawValue === "string") {
      const parsed = parseModelSpec(rawValue);
      primaryRaw = parsed.model;
      effort = parsed.effort;
      fallbacksRaw = parsed.fallbacks;
    } else if (typeof rawValue === "object") {
      const parsed = splitEffort(rawValue.model || "");
      primaryRaw = parsed.model;
      effort = String(rawValue.effort || parsed.effort || "").trim().toLowerCase();
      if (effort && !VALID_EFFORTS.has(effort)) {
        throw new Error(`Invalid effort "${effort}". Valid: ${[...VALID_EFFORTS].join(", ")}`);
      }
      if (rawValue.promptMode) {
        const pm = String(rawValue.promptMode).trim().toLowerCase();
        if (!PROMPT_MODES.includes(pm)) {
          throw new Error(`Invalid promptMode "${pm}". Valid: ${PROMPT_MODES.join(", ")}`);
        }
        promptMode = pm;
      }
      if (Array.isArray(rawValue.fallbacks)) {
        fallbacksRaw = rawValue.fallbacks
          .map((f) =>
            typeof f === "string"
              ? splitEffort(f)
              : { model: String(f?.model || ""), effort: String(f?.effort || "").toLowerCase() }
          )
          .filter((f) => f.model);
      }
    }

    const resolved = resolveModelName(primaryRaw, available);
    if (resolved.error) {
      if (allowUnknown && (!resolved.candidates || resolved.candidates.length === 0)) {
        resolved.id = primaryRaw;
        resolved.label = primaryRaw;
        delete resolved.error;
      } else {
        throw new Error(`[${role}] ${resolved.error}`);
      }
    }

    if (role === "main" && isNativeModel(resolved.id)) {
      throw new Error('[main] Native subagent tiers (native:*) cannot be assigned to "main". Choose a session model instead.');
    }

    // If a built-in base model was combined with a valid tier effort (e.g. gemini-4-neon:xhigh), promote to exact CLI label.
    if (!isNativeModel(resolved.id) && effort && resolved.apiModel && BUILTIN_VARIANTS[resolved.apiModel]) {
      const composed = composeBuiltinModel(resolved.apiModel, effort);
      if (composed && composed.tier === effort) {
        resolved.id = composed.id;
        resolved.label = composed.label;
      }
    }

    const effectiveEffort = isNativeModel(resolved.id) ? "" : effort;

    const resolvedFallbacks = [];
    for (const fb of fallbacksRaw) {
      const fbRes = resolveModelName(fb.model, available);
      if (fbRes.error) {
        if (allowUnknown && (!fbRes.candidates || fbRes.candidates.length === 0)) {
          resolvedFallbacks.push({ model: fb.model, effort: fb.effort || "" });
        } else {
          throw new Error(`[${role} fallback] ${fbRes.error}`);
        }
      } else {
        resolvedFallbacks.push({ model: fbRes.id, effort: isNativeModel(fbRes.id) ? "" : fb.effort || "" });
      }
    }

    config.roles[role] = {
      model: resolved.id,
      label: resolved.label,
      effort: effectiveEffort,
      promptMode,
      fallbacks: resolvedFallbacks,
    };
    changed.push({ role, entry: config.roles[role] });

    if (role === "main") {
      settingsSynced = syncMainToSettings(resolved.label || resolved.id, settingsPath);
    }
  }

  const saved = saveConfig(config, configPath);
  return { config: saved, changed, settingsSynced };
}

export function resetRoles(target = "all", { configPath = getConfigPath() } = {}) {
  const config = loadConfig(configPath);
  const t = String(target || "all").trim().toLowerCase();
  if (t === "all") {
    const empty = emptyConfig();
    saveConfig(empty, configPath);
    return { config: empty, reset: [...ROLE_NAMES] };
  }
  if (!ROLE_NAMES.includes(t)) {
    throw new Error(`Invalid role "${target}". Valid: all, ${ROLE_NAMES.join(", ")}`);
  }
  config.roles[t] = { model: "", label: "", effort: "", fallbacks: [] };
  const saved = saveConfig(config, configPath);
  return { config: saved, reset: [t] };
}

export function setRolePromptMode(role, promptMode, { configPath = getConfigPath() } = {}) {
  const r = String(role || "").trim().toLowerCase();
  if (!ROLE_NAMES.includes(r)) {
    throw new Error(`Invalid role "${role}". Valid roles: ${ROLE_NAMES.join(", ")}`);
  }
  const pm = String(promptMode || "").trim().toLowerCase();
  if (!PROMPT_MODES.includes(pm)) {
    throw new Error(`Invalid prompt mode "${promptMode}". Valid: ${PROMPT_MODES.join(", ")}`);
  }
  const cfg = loadConfig(configPath);
  cfg.roles[r].promptMode = pm;
  return saveConfig(cfg, configPath);
}

export function formatRolesMarkdown(config, currentSettingsModel = "", configPath = getConfigPath()) {
  const lines = [
    "### Model Roles (`agy-roles`)",
    "",
    "| Role | Model | Effort | Prompt | Fallbacks |",
    "| :--- | :--- | :--- | :--- | :--- |",
  ];
  for (const r of ROLE_NAMES) {
    const entry = config?.roles?.[r] || {};
    const display = entry.label || entry.model || "_(unset)_";
    const effort = entry.effort || "—";
    const isAgyManaged = r === "main" || isNativeModel(entry.model);
    const pm = entry.promptMode || (hasCustomPrompt(configPath, r) ? "custom" : "default");
    const promptTag = isAgyManaged ? "— (agy)" : pm === "custom" && !hasCustomPrompt(configPath, r) ? "default" : pm;
    const fb = entry.fallbacks?.length
      ? entry.fallbacks.map((f) => (f.effort ? `${f.model}:${f.effort}` : f.model)).join(", ")
      : "—";
    lines.push(`| **\`${r}\`** | ${display} | ${effort} | ${promptTag} | ${fb} |`);
  }
  const opts = config?.options || {
    inheritRules: true,
    inheritSkills: true,
    delegation: "balanced",
    advisorMode: "off",
    advisorMinSeverity: "concern",
  };
  const globalPromptTag = hasCustomPrompt(configPath, "global") ? "custom" : "none";
  lines.push("");
  lines.push(
    `- Delegation: \`${opts.delegation || "balanced"}\` · Advisor: \`${opts.advisorMode || "off"}\` (min \`${opts.advisorMinSeverity || "concern"}\`, immune \`${opts.advisorImmuneTurns ?? 3}\`) · Inherit rules: \`${opts.inheritRules ? "on" : "off"}\` · skills: \`${opts.inheritSkills ? "on" : "off"}\` · Global prompt: \`${globalPromptTag}\``
  );
  if (currentSettingsModel) {
    lines.push(`- \`settings.json\` default model: \`${currentSettingsModel}\``);
  }
  lines.push(
    "- Setup UI: `/roles` · Delegation: `/roles delegation <off|balanced|eager|always>` · Advisor: `/roles advisor <off|edits|always>`"
  );
  return lines.join("\n");
}

export function formatSessionSummary(config) {
  const active = ROLE_NAMES.filter((r) => config?.roles?.[r]?.model).map((r) => {
    const e = config.roles[r];
    if (isNativeModel(e.model)) {
      const tier = getNativeTier(e.model);
      return `${r}=native:${tier} (use invoke_subagent Model="${tier}")`;
    }
    return `${r}=${e.label || e.model}${e.effort ? `:${e.effort}` : ""}`;
  });
  if (active.length === 0) return "";
  const delegation = DELEGATION_MODES.includes(config?.options?.delegation)
    ? config.options.delegation
    : "balanced";
  return `[agy-roles] Active model roles: ${active.join(" | ")}. ${DELEGATION_DIRECTIVES[delegation]} Route native:* roles via native \`invoke_subagent\` and API roles via \`run_role\`.`;
}

export function loadWorkspaceInstructions(cwd) {
  const sections = [];
  let total = 0;
  const maxTotal = 6000;
  const candidates = ["AGENTS.md", "GEMINI.md"].map((name) => ({ label: name, filePath: path.join(cwd, name) }));
  const wsRulesDir = path.join(cwd, ".agents", "rules");
  if (fs.existsSync(wsRulesDir)) {
    try {
      for (const f of fs.readdirSync(wsRulesDir).filter((n) => n.endsWith(".md")).sort()) {
        candidates.push({ label: `.agents/rules/${f}`, filePath: path.join(wsRulesDir, f) });
      }
    } catch {
      // ignore
    }
  }
  for (const c of candidates) {
    try {
      if (!fs.existsSync(c.filePath) || !fs.statSync(c.filePath).isFile()) continue;
      const text = fs.readFileSync(c.filePath, "utf8").trim();
      if (!text) continue;
      const remaining = maxTotal - total;
      if (remaining <= 0) break;
      const clipped = text.length > remaining ? `${text.slice(0, remaining)}\n... [truncated]` : text;
      sections.push(`# Workspace ${c.label}\n${clipped}`);
      total += clipped.length;
    } catch {
      // ignore unreadable workspace rule files
    }
  }
  return sections.join("\n\n");
}

function loadSessionHistory(sessionsDir, conversationId) {
  if (!conversationId) return [];
  const safeId = String(conversationId).replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return [];
  const data = readJsonSafe(path.join(sessionsDir, `${safeId}.json`), null);
  return Array.isArray(data?.contents) ? data.contents : [];
}

function isUserTextTurn(msg) {
  return (
    msg &&
    msg.role === "user" &&
    Array.isArray(msg.parts) &&
    msg.parts.some((p) => typeof p?.text === "string" && !p.functionResponse)
  );
}

export function trimSessionContents(contents, maxMessages = 40) {
  if (!Array.isArray(contents)) return [];
  const sliced = contents.slice(-maxMessages);
  // Drop leading orphan model/functionResponse turns so the next API call never gets HTTP 400.
  while (sliced.length > 0 && !isUserTextTurn(sliced[0])) {
    sliced.shift();
  }
  return sliced;
}

function saveSessionHistory(sessionsDir, conversationId, contents) {
  const safeId = String(conversationId).replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return;
  const trimmed = trimSessionContents(contents, 40);
  safeWriteFile(path.join(sessionsDir, `${safeId}.json`), JSON.stringify({ contents: trimmed }, null, 2));
}

function extractTextFromParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => typeof p?.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("")
    .trim();
}

export function validateWorkspaceDir(cwd) {
  const raw = cwd !== undefined && cwd !== null && String(cwd).trim() !== "" ? String(cwd).trim() : process.cwd();
  if (!path.isAbsolute(raw)) {
    throw new Error(`cwd must be an absolute directory path (got "${raw}").`);
  }
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Workspace directory does not exist: "${resolved}".`);
  }
  const realResolved = fs.realpathSync(resolved);
  const home = os.homedir() ? fs.realpathSync(os.homedir()) : "";
  const isRoot = path.dirname(realResolved) === realResolved;
  if (isRoot) {
    throw new Error(`Refusing to use filesystem root "${realResolved}" as workspace.`);
  }
  if (home && realResolved.toLowerCase() === home.toLowerCase()) {
    throw new Error(`Refusing to use home directory "${realResolved}" as workspace. Pass a project folder.`);
  }
  return resolved;
}

export function evictOldToolOutputs(contents, { keepRecentToolTurns = 6, maxChars = 4000 } = {}) {
  if (!Array.isArray(contents)) return [];
  const toolTurnIndices = [];
  for (let i = 0; i < contents.length; i++) {
    const msg = contents[i];
    if (msg?.role === "user" && Array.isArray(msg.parts) && msg.parts.some((p) => p?.functionResponse)) {
      toolTurnIndices.push(i);
    }
  }
  if (toolTurnIndices.length <= keepRecentToolTurns) return contents;

  const evictSet = new Set(toolTurnIndices.slice(0, toolTurnIndices.length - keepRecentToolTurns));
  return contents.map((msg, idx) => {
    if (!evictSet.has(idx)) return msg;
    return {
      ...msg,
      parts: msg.parts.map((p) => {
        const fr = p?.functionResponse;
        const out = fr?.response?.output;
        if (typeof out === "string" && out.length > maxChars) {
          const head = out.slice(0, 240).replace(/\s+$/g, "");
          return {
            ...p,
            functionResponse: {
              ...fr,
              response: {
                ...fr.response,
                output: `${head}\n... [compacted ${out.length - head.length} chars from earlier ${fr.name} output]`,
              },
            },
          };
        }
        return p;
      }),
    };
  });
}

async function runDirectAgentLoop({
  baseUrl,
  apiKey,
  apiModel,
  effort,
  systemText,
  initialContents,
  tools,
  cwd,
  mode,
  skillMap,
  deadline,
  maxToolRounds,
  fetchImpl,
}) {
  const contents = [...initialContents];
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1beta/models/${encodeURIComponent(apiModel)}:generateContent`;
  const isGemini = /^gemini-/i.test(apiModel);
  const thinkingBudget = isGemini && effort ? EFFORT_THINKING_BUDGET[effort] || 0 : 0;
  const effortIgnored = Boolean(effort && !isGemini);

  let totalPrompt = 0;
  let totalOutput = 0;
  let totalCache = 0;
  let toolCallsCount = 0;
  let turns = 0;
  let mutated = false;

  try {
    for (let round = 0; round <= maxToolRounds; round++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 1000) {
        throw new Error("Timed out");
      }

      if (tools && tools.length > 0 && round === maxToolRounds && round > 0) {
        // Final wrap-up round: nudge model to emit its final answer now that tools are disabled.
        contents.push({
          role: "user",
          parts: [{ text: "Tool budget reached. Output your final answer now without calling any more tools." }],
        });
      }

      const compactedContents = evictOldToolOutputs(contents);
      const body = {
        systemInstruction: { parts: [{ text: systemText }] },
        contents: compactedContents,
      };
      if (thinkingBudget > 0) {
        body.generationConfig = { thinkingConfig: { thinkingBudget } };
      }
      if (tools && tools.length > 0) {
        if (round < maxToolRounds) {
          body.tools = tools;
        } else if (isGemini && round > 0) {
          // Keep tool schemas for prior functionCall history while forbidding new calls (prevents UNEXPECTED_TOOL_CALL).
          body.tools = tools;
          body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
        }
      }

      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(remainingMs),
      });

      const rawText = await res.text();
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        // handled below
      }

      if (!res.ok) {
        const apiMsg = data?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
        throw new Error(`HTTP ${res.status}: ${apiMsg}`);
      }

      turns += 1;
      const usage = data?.usageMetadata || {};
      totalPrompt += Number(usage.promptTokenCount || 0);
      totalOutput += Number(usage.candidatesTokenCount || 0);
      totalCache += Number(usage.cachedContentTokenCount || 0);

      const candidate = data?.candidates?.[0];
      const parts = candidate?.content?.parts;
      if (!Array.isArray(parts) || parts.length === 0) {
        const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || "empty response";
        throw new Error(`Model returned no content (${reason}).`);
      }

      // Preserve exact model parts (including thoughtSignature for Gemini 4 multi-turn tool calls).
      contents.push({ role: "model", parts });

      const fnCalls = parts.filter((p) => p && p.functionCall).map((p) => p.functionCall);
      if (fnCalls.length === 0) {
        const finalText = extractTextFromParts(parts);
        if (!finalText) {
          if (round < maxToolRounds) {
            contents.push({
              role: "user",
              parts: [{ text: "Provide your concise final answer now in plain text without calling more tools." }],
            });
            continue;
          }
          throw new Error("Model returned an empty final response (thought-only).");
        }
        return {
          response: finalText,
          contents,
          numTurns: turns,
          toolCallsCount,
          effortIgnored,
          usage: {
            input_tokens: totalPrompt,
            output_tokens: totalOutput,
            cache_read_tokens: totalCache,
            total_tokens: totalPrompt + totalOutput,
          },
        };
      }

      if (round >= maxToolRounds) {
        throw new Error(`Exceeded max tool rounds (${maxToolRounds}) without final response.`);
      }

      const allReadOnly = fnCalls.length > 1 && fnCalls.every((c) => !MUTATING_TOOLS.has(c.name));
      let results;
      if (allReadOnly) {
        results = await Promise.all(
          fnCalls.map((call) => executeWorkerTool(call.name, call.args || {}, { cwd, mode, skillMap }))
        );
        toolCallsCount += fnCalls.length;
      } else {
        results = [];
        for (const call of fnCalls) {
          toolCallsCount += 1;
          if (mode === "edit" && MUTATING_TOOLS.has(call.name)) {
            mutated = true;
          }
          results.push(await executeWorkerTool(call.name, call.args || {}, { cwd, mode, skillMap }));
        }
      }

      const responseParts = fnCalls.map((call, idx) => {
        const fr = {
          name: call.name,
          response: results[idx],
        };
        if (call.id) fr.id = call.id;
        return { functionResponse: fr };
      });
      contents.push({ role: "user", parts: responseParts });
    }

    throw new Error(`Exceeded max tool rounds (${maxToolRounds}) without final response.`);
  } catch (err) {
    err.mutated = mutated;
    throw err;
  }
}

export async function runRole({
  role,
  prompt,
  mode = "research",
  cwd,
  conversationId = "",
  timeoutSeconds = 120,
  maxToolRounds = 12,
  inheritOverride = null,
  extraSystemText = "",
  configPath = getConfigPath(),
  settingsPath = getSettingsPath(),
  baseUrl = getEnv("GOOGLE_GEMINI_BASE_URL"),
  apiKey = getEnv("GEMINI_API_KEY"),
  fetchImpl = globalThis.fetch,
} = {}) {
  const r = String(role || "").trim().toLowerCase();
  if (!ROLE_NAMES.includes(r)) {
    throw new Error(`Invalid role "${role}". Valid roles: ${ROLE_NAMES.join(", ")}`);
  }
  const promptText = String(prompt || "").trim();
  if (!promptText) {
    throw new Error("prompt is required.");
  }
  const normalizedMode = String(mode || "research").trim().toLowerCase();
  if (!["research", "edit", "plan"].includes(normalizedMode)) {
    throw new Error(`Invalid mode "${mode}". Valid modes: research, edit, plan`);
  }

  const config = loadConfig(configPath);
  const roleEntry = config.roles[r];
  const fallbackEntry = !roleEntry?.model && r !== "main" ? config.roles.main : null;
  const activeEntry = roleEntry?.model ? roleEntry : fallbackEntry;

  if (!activeEntry?.model) {
    throw new Error(`Role "${r}" is not configured (and "main" is also unset). Run /roles to configure models.`);
  }

  if (isNativeModel(activeEntry.model)) {
    const tier = getNativeTier(activeEntry.model);
    return {
      role: r,
      model: activeEntry.label || activeEntry.model,
      apiModel: `native:${tier}`,
      effort: "",
      effortIgnored: false,
      mode: normalizedMode,
      fallbackUsed: false,
      nativeRedirect: true,
      nativeTier: tier,
      conversationId: "",
      response: `Role "${r}" is configured for native Antigravity delegation (${activeEntry.model}). Delegate this task directly using the built-in \`invoke_subagent\` tool with \`Model: "${tier}"\` so it runs natively under your active Antigravity session.`,
      durationSeconds: 0,
      numTurns: 0,
      toolCallsCount: 0,
      usage: null,
    };
  }

  if (!baseUrl || !apiKey) {
    const tierHint = r === "smart" || r === "plan" ? "pro" : "flash";
    throw new Error(
      `Direct API is not configured (missing GOOGLE_GEMINI_BASE_URL or GEMINI_API_KEY). Switch role "${r}" to native:${tierHint} via /roles or delegate using native invoke_subagent (Model: "${tierHint}").`
    );
  }

  const candidates = [
    { model: activeEntry.model, label: activeEntry.label || activeEntry.model, effort: activeEntry.effort || "" },
    ...(activeEntry.fallbacks || []).map((f) => ({ model: f.model, label: f.model, effort: f.effort || "" })),
  ];

  const workDir = validateWorkspaceDir(cwd);
  const baseOpts = config.options || { inheritRules: true, inheritSkills: true };
  const opts = inheritOverride ? { ...baseOpts, ...inheritOverride } : baseOpts;
  const effectivePromptMode =
    activeEntry.promptMode && activeEntry.promptMode !== "default"
      ? activeEntry.promptMode
      : hasCustomPrompt(configPath, r)
        ? "custom"
        : "default";
  const promptInfo = loadRolePrompt(configPath, r, effectivePromptMode);
  const modeNote =
    normalizedMode === "edit"
      ? `Workspace root: ${workDir}. You may read, edit, create files, and run verification commands inside the workspace.`
      : `Workspace root: ${workDir}. Mode is "${normalizedMode}" (read-only). Do not modify files.`;

  const inheritedRules = opts.inheritRules ? loadInheritedRules(workDir) : loadWorkspaceInstructions(workDir);
  const skillMap = opts.inheritSkills ? discoverSkills(workDir) : new Map();
  const skillsCatalog = opts.inheritSkills ? formatSkillsCatalog(skillMap) : "";

  const systemText = [promptInfo.text, modeNote, inheritedRules, skillsCatalog, extraSystemText]
    .filter(Boolean)
    .join("\n\n");
  const tools = getToolDeclarations(normalizedMode, { hasSkills: skillMap.size > 0 });
  const sessionsDir = getSessionsDir(configPath);
  const convId = conversationId || crypto.randomUUID();
  const priorContents = conversationId ? loadSessionHistory(sessionsDir, conversationId) : [];
  const initialContents = [...priorContents, { role: "user", parts: [{ text: promptText }] }];

  const clampedTimeoutMs = Math.max(15, Math.min(600, Number(timeoutSeconds) || 120)) * 1000;
  const startMs = Date.now();
  const deadline = startMs + clampedTimeoutMs;
  const errors = [];

  for (let i = 0; i < candidates.length; i++) {
    if (deadline - Date.now() <= 1000) {
      errors.push(`timeout budget (${Math.round(clampedTimeoutMs / 1000)}s) exhausted before fallback`);
      break;
    }
    const cand = candidates[i];
    const { apiModel, inferredEffort } = resolveApiModelInfo(cand.model, settingsPath);
    const effectiveEffort = cand.effort || inferredEffort;
    try {
      const res = await runDirectAgentLoop({
        baseUrl,
        apiKey,
        apiModel,
        effort: effectiveEffort,
        systemText,
        initialContents,
        tools,
        cwd: workDir,
        mode: normalizedMode,
        skillMap,
        deadline,
        maxToolRounds,
        fetchImpl,
      });

      saveSessionHistory(sessionsDir, convId, evictOldToolOutputs(res.contents));
      return {
        role: r,
        model: cand.label || cand.model,
        apiModel,
        effort: effectiveEffort,
        effortIgnored: res.effortIgnored,
        mode: normalizedMode,
        fallbackUsed: i > 0,
        conversationId: convId,
        response: res.response,
        durationSeconds: (Date.now() - startMs) / 1000,
        numTurns: res.numTurns,
        toolCallsCount: res.toolCallsCount,
        usage: res.usage,
      };
    } catch (err) {
      errors.push(`${cand.model} (${apiModel}): ${err?.message || String(err)}`);
      if (err?.mutated) {
        throw new Error(
          `run_role("${r}") failed after modifying the workspace (aborted fallback to avoid replaying edits/commands):\n- ${errors.join("\n- ")}`
        );
      }
    }
  }

  throw new Error(`run_role("${r}") failed across all models:\n- ${errors.join("\n- ")}`);
}

export async function runRoleBatch(tasks, sharedOpts = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("tasks must be a non-empty array.");
  }
  if (tasks.length > 8) {
    throw new Error("At most 8 tasks may be batched in one run_role call.");
  }

  const settled = await Promise.allSettled(
    tasks.map((t) =>
      runRole({
        ...sharedOpts,
        role: t.role,
        prompt: t.prompt,
        mode: t.mode || sharedOpts.mode || "research",
        cwd: t.cwd || sharedOpts.cwd,
        conversationId: t.conversation_id || t.conversationId || "",
        timeoutSeconds: t.timeout_seconds ?? t.timeoutSeconds ?? sharedOpts.timeoutSeconds,
      })
    )
  );

  return settled.map((item, idx) => {
    const spec = tasks[idx];
    if (item.status === "fulfilled") {
      return { ok: true, index: idx, label: spec.label || spec.role, result: item.value };
    }
    return {
      ok: false,
      index: idx,
      label: spec.label || spec.role,
      role: spec.role,
      error: item.reason?.message || String(item.reason),
    };
  });
}
