import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROMPT_MODES = ["default", "agy", "custom"];

export const AGY_DEFAULT_PROMPT = [
  "You are a capable, concise AI coding assistant operating inside the user's workspace.",
  "Follow these principles:",
  "- Inspect relevant files and callers before editing; make minimal, complete, well-verified changes.",
  "- Use GitHub-flavored markdown and clickable file:// links with forward slashes when referencing files.",
  "- Keep responses concise and factual; cite exact file paths, line numbers, and real tool outputs.",
  "- Never fabricate tool outputs or claim checks passed without running them; report unknowns and limits plainly.",
].join("\n");

export const DEFAULT_ROLE_PROMPTS = {
  main: "You are a senior software engineering assistant. Be concise, accurate, and cite exact file paths and line numbers.",
  smart: [
    "You are a senior architect, debugger, and code reviewer reporting to the primary agent.",
    "- Ground every claim in files you actually read; cite exact `path:line` anchors.",
    "- For reviews or bug hunts, rank concrete findings with priority (`P0` blocker / `P1` fix soon / `P2` minor) and state: defect, trigger condition, and real impact.",
    "- Separate verified facts from untested assumptions; skip style nitpicks and speculative rewrites.",
  ].join("\n"),
  fast: [
    "You are a fast execution and research worker. Your output is a compressed handoff for the primary agent — the user does not see you directly.",
    "- Stay strictly inside the assigned scope; return compact conclusions with `path:line` anchors so the primary agent does not need to re-read files.",
    "- Prefer targeted `grep_search` and line-ranged `read_file` over reading whole large files.",
    "- In edit mode: prefer modifying existing files over creating new ones, never add unrequested docs (`*.md`), and omit verbose tool narration.",
  ].join("\n"),
  plan: [
    "You are a technical planner working read-only before implementation.",
    "- Inspect the relevant files and callers first; never invent file paths, symbols, or APIs you have not verified.",
    "- Output an execution-ready brief: (1) Scope & touched files (`path:line`), (2) Ordered steps with contracts/boundaries, (3) Edge cases & exact verification checks.",
    "- Keep it concise and concrete — no boilerplate prose.",
  ].join("\n"),
  commit: [
    "You write crisp Conventional Commits messages, changelogs, and PR summaries grounded strictly in the real diff.",
    "- Synthesize one umbrella headline covering the full changeset instead of copying a single minor bullet.",
    "- Do not repeat the commit type word inside the subject; respect length limits (<=72 chars for subject) and drop filler or trailing periods.",
    "- Never invent changes that are not in the supplied diff or files.",
  ].join("\n"),
  advisor: [
    "You are an independent peer reviewer inspecting the primary agent's completed turn.",
    "- Focus ONLY on concrete technical defects, missed explicit user requirements, premature 'done' claims, thin verification for risky changes, wrong direction, or security/data-loss risks.",
    "- Silence/ok preferred when on track. Never repeat errors the primary agent already saw, never tell it to ask the user for clarification/ceremony, never second-guess sound committed decisions, never police diff size when aligned with the ask, and never raise unsolicited backwards-compatibility warnings.",
    "- Evidence rule: cite ONLY transcript text, rendered tool outputs, or files you personally read. Unrendered/elided tool arguments or outputs are UNKNOWN — never assert hidden values or caller mistakes.",
    "- Severity guide:",
    "  * `ok`: on track, no material defect (put a concise 1-line check confirmation in `note`).",
    "  * `nit`: non-urgent cleanup, simplification, or minor non-breaking edge case.",
    "  * `concern`: wrong code path, missing constraint, guessing accessible source/logs instead of checking, bypassing an obvious check/tool, local workaround ignoring upstream cause, or churning without progress.",
    "  * `blocker`: contradicts explicit user instruction, hands off unverified/stubbed/broken work as 'done', skips required verification for risky edits, or stalls in a rabbit hole.",
    '- Output ONLY compact JSON: {"verdict":"ok|nit|concern|blocker","note":"1 short concise line in the user\'s language"}.',
  ].join("\n"),
};

// Host-only plugin rules that reference MCP tools or orchestration unavailable inside direct API workers.
const SKIP_PLUGIN_RULES = new Set(["agy-roles", "agy-fast"]);
const SKIP_PLUGIN_SKILLS = new Set(["agy-roles"]);

const MAX_RULES_CHARS = 16000;
const MAX_SKILL_DESC_CHARS = 140;
const CACHE_TTL_MS = 30_000;

const rulesCache = new Map();
const skillsCache = new Map();

export function clearContextCache() {
  rulesCache.clear();
  skillsCache.clear();
}

function readJsonQuiet(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function stripFrontmatter(markdown) {
  const text = String(markdown || "").replace(/^\uFEFF/, "");
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (m ? text.slice(m[0].length) : text).trim();
}

export function parseSkillFrontmatter(markdown, fallbackName = "") {
  const text = String(markdown || "").replace(/^\uFEFF/, "");
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    return { name: fallbackName, description: "" };
  }
  const lines = fmMatch[1].split(/\r?\n/);
  let name = fallbackName;
  let description = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nameMatch = line.match(/^name:\s*(.+?)\s*$/);
    if (nameMatch) {
      name = nameMatch[1].replace(/^['"]|['"]$/g, "").trim() || fallbackName;
      continue;
    }
    const descMatch = line.match(/^description:\s*(.*)$/);
    if (descMatch) {
      const val = descMatch[1].trim();
      if (val === ">" || val === ">-" || val === "|" || val === "|-") {
        const block = [];
        while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
          i += 1;
          const t = lines[i].trim();
          if (t) block.push(t);
        }
        description = block.join(" ");
      } else {
        const block = [val.replace(/^['"]|['"]$/g, "")];
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
          i += 1;
          block.push(lines[i].trim());
        }
        description = block.join(" ").trim();
      }
    }
  }

  return { name, description };
}

function getEnabledPlugins(geminiConfigDir) {
  const pluginsDir = path.join(geminiConfigDir, "plugins");
  if (!fs.existsSync(pluginsDir)) return [];
  const cfg = readJsonQuiet(path.join(geminiConfigDir, "config.json")) || {};
  const pluginToggles = cfg.plugins && typeof cfg.plugins === "object" ? cfg.plugins : {};

  let entries;
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(pluginsDir, ent.name);
    const manifest = readJsonQuiet(path.join(dir, "plugin.json"));
    const toggle = pluginToggles[ent.name];
    const enabled =
      toggle && typeof toggle.enabled === "boolean"
        ? toggle.enabled
        : !(manifest && manifest.disabled === true);
    if (enabled) out.push({ name: ent.name, dir });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function loadInheritedRules(cwd, { homeDir = os.homedir(), maxChars = MAX_RULES_CHARS, useCache = true } = {}) {
  const cacheKey = `${homeDir}|${cwd || ""}|${maxChars}`;
  if (useCache) {
    const hit = rulesCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.value;
  }
  const geminiConfigDir = path.join(homeDir, ".gemini", "config");
  const candidates = [];

  // 1. Global user rules (~/.gemini/config/rules/*.md, AGENTS.md, GEMINI.md)
  const globalRulesDir = path.join(geminiConfigDir, "rules");
  if (fs.existsSync(globalRulesDir)) {
    try {
      const files = fs
        .readdirSync(globalRulesDir)
        .filter((f) => f.endsWith(".md"))
        .sort();
      for (const f of files) {
        candidates.push({ label: `global:${f}`, filePath: path.join(globalRulesDir, f) });
      }
    } catch {
      // ignore
    }
  }
  for (const name of ["AGENTS.md", "GEMINI.md"]) {
    candidates.push({ label: `global:${name}`, filePath: path.join(geminiConfigDir, name) });
  }

  // 2. Enabled plugin rules (e.g. caveman, ponytail, custom plugins — skip host-only plugins)
  for (const plugin of getEnabledPlugins(geminiConfigDir)) {
    if (SKIP_PLUGIN_RULES.has(plugin.name)) continue;
    const pRulesDir = path.join(plugin.dir, "rules");
    if (!fs.existsSync(pRulesDir)) continue;
    try {
      const files = fs
        .readdirSync(pRulesDir)
        .filter((f) => f.endsWith(".md"))
        .sort();
      for (const f of files) {
        candidates.push({ label: `plugin:${plugin.name}/${f}`, filePath: path.join(pRulesDir, f) });
      }
    } catch {
      // ignore
    }
  }

  // 3. Workspace rules (<cwd>/AGENTS.md, GEMINI.md, .agents/rules/*.md)
  if (cwd) {
    for (const name of ["AGENTS.md", "GEMINI.md"]) {
      candidates.push({ label: `workspace:${name}`, filePath: path.join(cwd, name) });
    }
    const wsRulesDir = path.join(cwd, ".agents", "rules");
    if (fs.existsSync(wsRulesDir)) {
      try {
        const files = fs
          .readdirSync(wsRulesDir)
          .filter((f) => f.endsWith(".md"))
          .sort();
        for (const f of files) {
          candidates.push({ label: `workspace:.agents/rules/${f}`, filePath: path.join(wsRulesDir, f) });
        }
      } catch {
        // ignore
      }
    }
  }

  const seen = new Set();
  const sections = [];
  let total = 0;

  for (const c of candidates) {
    try {
      if (!fs.existsSync(c.filePath) || !fs.statSync(c.filePath).isFile()) continue;
      const real = fs.realpathSync(c.filePath).toLowerCase();
      if (seen.has(real)) continue;
      seen.add(real);

      const raw = stripFrontmatter(fs.readFileSync(c.filePath, "utf8"));
      if (!raw) continue;
      const remaining = maxChars - total;
      if (remaining <= 100) break;
      const body = raw.length > remaining ? `${raw.slice(0, remaining)}\n... [truncated]` : raw;
      sections.push(`<RULE[${c.label}]>\n${body}\n</RULE[${c.label}]>`);
      total += body.length;
    } catch {
      // ignore unreadable rule files
    }
  }

  const value = sections.join("\n\n");
  if (useCache) {
    if (rulesCache.size > 32) rulesCache.clear();
    rulesCache.set(cacheKey, { ts: Date.now(), value });
  }
  return value;
}

function findGitRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
    } catch {
      // ignore
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function loadWatchdogFiles(cwd, configPath = "", { homeDir = os.homedir(), maxChars = 6000 } = {}) {
  const userCandidates = [];
  if (configPath) {
    userCandidates.push({ label: "user:WATCHDOG.md", filePath: path.join(path.dirname(configPath), "WATCHDOG.md") });
  }
  userCandidates.push({ label: "user:WATCHDOG.md", filePath: path.join(homeDir, ".gemini", "config", "WATCHDOG.md") });

  const projectCandidates = [];
  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    const stopAt = findGitRoot(resolvedCwd) || path.resolve(homeDir);
    const dirs = [];
    let cur = resolvedCwd;
    while (true) {
      dirs.push(cur);
      if (cur.toLowerCase() === stopAt.toLowerCase()) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    // Order ancestor -> leaf so the narrowest directory guidance sits last (most prominent).
    dirs.reverse();
    for (const dir of dirs) {
      const ownerBase = path.basename(dir);
      const isHiddenOwner = ownerBase.startsWith(".") && ownerBase !== ".";
      for (const rel of [".agy/WATCHDOG.md", ".omp/WATCHDOG.md", "WATCHDOG.md"]) {
        if (isHiddenOwner && !rel.startsWith(".")) continue;
        projectCandidates.push({
          label: path.relative(resolvedCwd, path.join(dir, rel)) || rel,
          filePath: path.join(dir, rel),
        });
      }
    }
  }

  const seen = new Set();
  const blocks = [];
  let total = 0;

  for (const c of [...userCandidates, ...projectCandidates]) {
    try {
      if (!fs.existsSync(c.filePath) || !fs.statSync(c.filePath).isFile()) continue;
      const real = fs.realpathSync(c.filePath).toLowerCase();
      if (seen.has(real)) continue;
      seen.add(real);

      const text = stripFrontmatter(fs.readFileSync(c.filePath, "utf8"));
      if (!text) continue;
      const remaining = maxChars - total;
      if (remaining <= 100) break;
      const clipped = text.length > remaining ? `${text.slice(0, remaining)}\n... [truncated]` : text;
      blocks.push(`Especially pay attention to:\n<attention source="${c.label.replace(/"/g, "'")}">\n${clipped}\n</attention>`);
      total += clipped.length;
    } catch {
      // ignore unreadable WATCHDOG.md
    }
  }

  return blocks.join("\n\n");
}

function scanSkillsDir(skillsDir, source, map) {
  if (!fs.existsSync(skillsDir)) return;
  let entries;
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const skillDir = path.join(skillsDir, ent.name);
    const skillFile = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillFile)) continue;
    try {
      const content = fs.readFileSync(skillFile, "utf8");
      const { name, description } = parseSkillFrontmatter(content, ent.name);
      if (!name) continue;
      const key = name.toLowerCase();
      // Higher-priority roots are scanned first and win on name collisions.
      if (!map.has(key)) {
        map.set(key, {
          name,
          description: description || `Skill ${name}`,
          dir: skillDir,
          skillFile,
          source,
        });
      }
    } catch {
      // ignore unreadable skill
    }
  }
}

export function discoverSkills(cwd, { homeDir = os.homedir(), useCache = true } = {}) {
  const cacheKey = `${homeDir}|${cwd || ""}`;
  if (useCache) {
    const hit = skillsCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.value;
  }
  const map = new Map();
  const geminiConfigDir = path.join(homeDir, ".gemini", "config");

  // Priority: 1) workspace .agents/skills, 2) global ~/.gemini/config/skills & ~/.agents/skills, 3) enabled plugins
  if (cwd) {
    scanSkillsDir(path.join(cwd, ".agents", "skills"), "workspace", map);
  }
  scanSkillsDir(path.join(geminiConfigDir, "skills"), "global", map);
  scanSkillsDir(path.join(homeDir, ".agents", "skills"), "global", map);

  for (const plugin of getEnabledPlugins(geminiConfigDir)) {
    if (SKIP_PLUGIN_SKILLS.has(plugin.name)) continue;
    scanSkillsDir(path.join(plugin.dir, "skills"), `plugin:${plugin.name}`, map);
  }

  if (useCache) {
    if (skillsCache.size > 32) skillsCache.clear();
    skillsCache.set(cacheKey, { ts: Date.now(), value: map });
  }
  return map;
}

export function formatSkillsCatalog(skillMap) {
  if (!skillMap || skillMap.size === 0) return "";
  const items = [...skillMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const lines = [
    "<skills>",
    "If any skill below matches your task, call `read_skill({ name })` to load its full SKILL.md instructions before acting:",
  ];
  for (const s of items) {
    const desc =
      s.description.length > MAX_SKILL_DESC_CHARS
        ? `${s.description.slice(0, MAX_SKILL_DESC_CHARS - 1)}…`
        : s.description;
    lines.push(`- ${s.name}: ${desc}`);
  }
  lines.push("</skills>");
  return lines.join("\n");
}

export function getPromptsDir(configPath) {
  return path.join(path.dirname(configPath), "prompts");
}

export function getPromptFilePath(configPath, role) {
  return path.join(getPromptsDir(configPath), `${String(role).toLowerCase()}.md`);
}

export function hasCustomPrompt(configPath, role) {
  const p = getPromptFilePath(configPath, role);
  try {
    return fs.existsSync(p) && fs.readFileSync(p, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

export function loadRolePrompt(configPath, role, promptMode = "default") {
  const r = String(role || "").toLowerCase();
  const mode = PROMPT_MODES.includes(String(promptMode || "").toLowerCase())
    ? String(promptMode).toLowerCase()
    : "default";
  const customFile = getPromptFilePath(configPath, r);

  let rolePrompt = DEFAULT_ROLE_PROMPTS[r] || "";
  let resolvedMode = mode;
  let isCustom = false;

  if (mode === "agy") {
    rolePrompt = AGY_DEFAULT_PROMPT;
  } else if (mode === "custom" || mode === "default") {
    try {
      if (fs.existsSync(customFile)) {
        const text = fs.readFileSync(customFile, "utf8").trim();
        if (text && (mode === "custom" || mode === "default")) {
          // If a custom prompt file exists and mode isn't explicitly "agy", prefer it unless user switched mode.
          if (mode === "custom") {
            rolePrompt = text;
            isCustom = true;
          }
        }
      }
    } catch {
      // fall back to default
    }
    // Backward compatibility: if mode was not explicitly set to "agy" and custom file exists when mode === "custom"
    if (mode === "custom" && !isCustom) {
      resolvedMode = "default";
    }
  }

  // Optional global custom prompt appended across all roles (prompts/global.md).
  let globalExtra = "";
  const globalFile = getPromptFilePath(configPath, "global");
  try {
    if (fs.existsSync(globalFile)) {
      globalExtra = fs.readFileSync(globalFile, "utf8").trim();
    }
  } catch {
    // ignore
  }

  return {
    text: [rolePrompt, globalExtra].filter(Boolean).join("\n\n"),
    rolePrompt,
    globalExtra,
    mode: resolvedMode,
    isCustom,
    filePath: customFile,
  };
}

export function ensurePromptFile(configPath, role) {
  const r = String(role || "").toLowerCase();
  const filePath = getPromptFilePath(configPath, r);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) {
    const header =
      r === "global"
        ? "# Custom global instructions appended to all agy-roles workers.\n# Delete or empty this file to disable.\n\n"
        : `${DEFAULT_ROLE_PROMPTS[r] || ""}\n`;
    fs.writeFileSync(filePath, header, "utf8");
  }
  return filePath;
}

export function resetPromptFile(configPath, role) {
  const r = String(role || "all").toLowerCase();
  const targets = r === "all" ? [...Object.keys(DEFAULT_ROLE_PROMPTS), "global"] : [r];
  const removed = [];
  for (const t of targets) {
    const p = getPromptFilePath(configPath, t);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
      removed.push(t);
    }
  }
  return removed;
}
