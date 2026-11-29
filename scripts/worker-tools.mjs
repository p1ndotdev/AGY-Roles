import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__"]);
const MAX_READ_BYTES = 24 * 1024;
const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 12000;
const MAX_REGEX_LEN = 200;

function isOutside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function realpathNearest(p, depth = 0) {
  if (depth > 10) throw new Error(`Too many symlink levels resolving "${p}".`);
  let cur = p;
  const suffix = [];
  while (true) {
    const st = lstatSafe(cur);
    if (st) {
      if (st.isSymbolicLink()) {
        // Resolve dangling symlinks manually so links pointing outside workspace cannot bypass the sandbox.
        try {
          return path.join(fs.realpathSync(cur), ...suffix);
        } catch {
          const linkTarget = fs.readlinkSync(cur);
          const resolvedLink = path.resolve(path.dirname(cur), linkTarget);
          return realpathNearest(path.join(resolvedLink, ...suffix), depth + 1);
        }
      }
      return path.join(fs.realpathSync(cur), ...suffix);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return p;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
}

export function resolveInWorkspace(workspaceRoot, targetPath = ".") {
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(root, String(targetPath || "."));
  if (isOutside(root, resolved)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}".`);
  }
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const realTarget = realpathNearest(resolved);
  if (isOutside(realRoot, realTarget)) {
    throw new Error(`Path "${targetPath}" escapes workspace root via symlink.`);
  }
  return resolved;
}

function truncateText(text, maxChars = MAX_OUTPUT_CHARS) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n... [truncated ${s.length - maxChars} chars]`;
}

function walkFiles(dir, root, results, limit) {
  if (results.length >= limit) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (results.length >= limit) return;
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (ent.isDirectory()) {
      results.push(`${rel}/`);
      walkFiles(full, root, results, limit);
    } else {
      results.push(rel);
    }
  }
}

function execListFiles(cwd, args) {
  const target = resolveInWorkspace(cwd, args?.dir || ".");
  const limit = Math.max(1, Math.min(300, Number(args?.max_entries) || 120));
  const results = [];
  walkFiles(target, path.resolve(cwd), results, limit);
  return results.length > 0 ? results.join("\n") : "(empty directory)";
}

function execReadFile(cwd, args) {
  if (!args?.path) throw new Error("path is required.");
  const target = resolveInWorkspace(cwd, args.path);
  if (!fs.existsSync(target)) throw new Error(`File not found: ${args.path}`);
  const stat = fs.statSync(target);
  if (stat.isDirectory()) throw new Error(`Path is a directory: ${args.path}`);
  if (stat.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(`File too large (${stat.size} bytes > ${MAX_FILE_SIZE_BYTES} limit): ${args.path}. Use grep_search instead.`);
  }

  const raw = fs.readFileSync(target, "utf8");
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, Number(args.start_line) || 1);
  const end = Math.min(lines.length, Number(args.end_line) || start + 299);
  const slice = lines.slice(start - 1, end);
  const numbered = slice.map((l, i) => `${start + i}: ${l}`).join("\n");
  const header = `File: ${args.path} (lines ${start}-${end} of ${lines.length})\n`;
  return truncateText(header + numbered, MAX_READ_BYTES);
}

function buildGrepMatcher(pattern, caseSensitive) {
  const flags = caseSensitive ? "" : "i";
  // Reject overly long or nested-quantifier patterns that risk catastrophic backtracking (ReDoS).
  const looksReDoS = pattern.length > MAX_REGEX_LEN || /\([^)]*[+*][^)]*\)[+*{]/.test(pattern);
  if (!looksReDoS) {
    try {
      const re = new RegExp(pattern, flags);
      return (line) => re.test(line);
    } catch {
      // fall through to literal match
    }
  }
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  return (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
}

function execGrepSearch(cwd, args) {
  const pattern = String(args?.pattern || "").trim();
  if (!pattern) throw new Error("pattern is required.");
  const base = resolveInWorkspace(cwd, args?.path || ".");
  const maxResults = Math.max(1, Math.min(100, Number(args?.max_results) || 40));
  const matchLine = buildGrepMatcher(pattern, Boolean(args?.case_sensitive));

  const root = path.resolve(cwd);
  const matches = [];
  const scanFile = (filePath) => {
    if (matches.length >= maxResults) return;
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      return;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    if (stat.size > 512 * 1024) return;
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      return;
    }
    // Skip binary files containing NUL bytes.
    if (buf.includes(0)) return;
    const rel = path.relative(root, filePath).replace(/\\/g, "/");
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (matchLine(lines[i])) {
        matches.push(`${rel}:${i + 1}: ${lines[i].slice(0, 240)}`);
        if (matches.length >= maxResults) return;
      }
    }
  };

  const scanDir = (dir) => {
    if (matches.length >= maxResults) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (matches.length >= maxResults) return;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) scanDir(full);
      else scanFile(full);
    }
  };

  if (fs.statSync(base).isFile()) scanFile(base);
  else scanDir(base);

  return matches.length > 0 ? truncateText(matches.join("\n")) : "No matches found.";
}

function execEditFile(cwd, args) {
  if (!args?.path) throw new Error("path is required.");
  if (typeof args.target !== "string" || !args.target) throw new Error("target is required.");
  if (typeof args.replacement !== "string") throw new Error("replacement is required.");
  const targetPath = resolveInWorkspace(cwd, args.path);
  if (!fs.existsSync(targetPath)) throw new Error(`File not found: ${args.path}`);

  const content = fs.readFileSync(targetPath, "utf8");
  const idx = content.indexOf(args.target);
  if (idx === -1) throw new Error(`Target text not found in ${args.path}.`);
  const secondIdx = content.indexOf(args.target, idx + args.target.length);
  if (secondIdx !== -1 && !args.replace_all) {
    throw new Error(`Target text appears multiple times in ${args.path}. Provide more surrounding context or set replace_all=true.`);
  }

  const updated = args.replace_all
    ? content.split(args.target).join(args.replacement)
    : content.slice(0, idx) + args.replacement + content.slice(idx + args.target.length);
  fs.writeFileSync(targetPath, updated, "utf8");
  return `Edited ${args.path}.`;
}

function execWriteFile(cwd, args) {
  if (!args?.path) throw new Error("path is required.");
  if (typeof args.content !== "string") throw new Error("content is required.");
  const targetPath = resolveInWorkspace(cwd, args.path);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, args.content, "utf8");
  return `Wrote ${args.path} (${args.content.length} chars).`;
}

function execRunCommand(cwd, args) {
  const command = String(args?.command || "").trim();
  if (!command) throw new Error("command is required.");
  const timeoutSec = Math.max(1, Math.min(60, Number(args?.timeout_seconds) || 30));
  const shellBin = process.platform === "win32" ? "cmd.exe" : "sh";
  const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const maxBytes = 1024 * 1024;

    const child = spawn(shellBin, shellArgs, {
      cwd: path.resolve(cwd),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, timeoutSec * 1000);

    child.stdout.on("data", (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(truncateText(`exit_code: -1\nerror: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const combined = [
        `exit_code: ${code ?? -1}`,
        timedOut ? `error: command timed out after ${timeoutSec}s` : "",
        stdout ? `stdout:\n${stdout}` : "",
        stderr ? `stderr:\n${stderr}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      resolve(truncateText(combined));
    });
  });
}

const READ_ONLY_DECLARATIONS = [
  {
    name: "list_files",
    description: "List files and directories inside the workspace.",
    parameters: {
      type: "OBJECT",
      properties: {
        dir: { type: "STRING", description: "Relative directory inside workspace (default '.')." },
        max_entries: { type: "INTEGER", description: "Max entries to return (default 120)." },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a text file inside the workspace with line numbers.",
    parameters: {
      type: "OBJECT",
      required: ["path"],
      properties: {
        path: { type: "STRING", description: "Relative or workspace path to read." },
        start_line: { type: "INTEGER", description: "1-based start line (default 1)." },
        end_line: { type: "INTEGER", description: "1-based inclusive end line (default start_line + 299)." },
      },
    },
  },
  {
    name: "grep_search",
    description: "Search text/regex across workspace files.",
    parameters: {
      type: "OBJECT",
      required: ["pattern"],
      properties: {
        pattern: { type: "STRING", description: "Regex or literal pattern to search for." },
        path: { type: "STRING", description: "Optional relative file or directory to scope search." },
        case_sensitive: { type: "BOOLEAN", description: "Case-sensitive match (default false)." },
        max_results: { type: "INTEGER", description: "Max matching lines (default 40)." },
      },
    },
  },
];

const EDIT_DECLARATIONS = [
  {
    name: "edit_file",
    description: "Replace an exact text block in an existing workspace file.",
    parameters: {
      type: "OBJECT",
      required: ["path", "target", "replacement"],
      properties: {
        path: { type: "STRING", description: "Relative or workspace path to edit." },
        target: { type: "STRING", description: "Exact existing text to replace." },
        replacement: { type: "STRING", description: "Replacement text." },
        replace_all: { type: "BOOLEAN", description: "Replace all occurrences (default false)." },
      },
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file inside the workspace.",
    parameters: {
      type: "OBJECT",
      required: ["path", "content"],
      properties: {
        path: { type: "STRING", description: "Relative or workspace path to write." },
        content: { type: "STRING", description: "Full file contents." },
      },
    },
  },
  {
    name: "run_command",
    description: "Run a non-interactive shell command inside the workspace (e.g. tests, typecheck, git diff).",
    parameters: {
      type: "OBJECT",
      required: ["command"],
      properties: {
        command: { type: "STRING", description: "Shell command to execute." },
        timeout_seconds: { type: "INTEGER", description: "Timeout in seconds (default 30, max 60)." },
      },
    },
  },
];

function execReadSkill(skillMap, args) {
  if (!skillMap || skillMap.size === 0) {
    throw new Error("No skills are available in this session.");
  }
  const rawName = String(args?.name || "").trim();
  if (!rawName) throw new Error("name is required.");
  const skill = skillMap.get(rawName.toLowerCase());
  if (!skill) {
    const sample = [...skillMap.values()]
      .slice(0, 15)
      .map((s) => s.name)
      .join(", ");
    throw new Error(`Unknown skill "${rawName}". Available include: ${sample}`);
  }
  const relFile = String(args?.file || "SKILL.md").trim() || "SKILL.md";
  const target = resolveInWorkspace(skill.dir, relFile);
  if (!fs.existsSync(target)) throw new Error(`File "${relFile}" not found in skill "${skill.name}".`);
  const stat = fs.statSync(target);
  if (stat.isDirectory()) throw new Error(`"${relFile}" is a directory in skill "${skill.name}".`);
  if (stat.size > MAX_FILE_SIZE_BYTES) throw new Error(`Skill file too large: ${relFile}`);
  const content = fs.readFileSync(target, "utf8");
  return truncateText(`Skill: ${skill.name} (${relFile})\n\n${content}`, MAX_READ_BYTES);
}

const READ_SKILL_DECLARATION = {
  name: "read_skill",
  description:
    "Load the full SKILL.md (or a relative reference file inside that skill folder) for a skill listed in <skills>.",
  parameters: {
    type: "OBJECT",
    required: ["name"],
    properties: {
      name: { type: "STRING", description: "Exact skill name from the <skills> catalog." },
      file: { type: "STRING", description: "Optional relative path inside the skill directory (default 'SKILL.md')." },
    },
  },
};

export function getToolDeclarations(mode = "research", { hasSkills = false } = {}) {
  const base = hasSkills ? [...READ_ONLY_DECLARATIONS, READ_SKILL_DECLARATION] : [...READ_ONLY_DECLARATIONS];
  if (mode === "edit") {
    return [{ functionDeclarations: [...base, ...EDIT_DECLARATIONS] }];
  }
  return [{ functionDeclarations: base }];
}

export async function executeWorkerTool(name, args, { cwd, mode = "research", skillMap = null }) {
  try {
    if (name === "list_files") return { output: execListFiles(cwd, args) };
    if (name === "read_file") return { output: execReadFile(cwd, args) };
    if (name === "grep_search") return { output: execGrepSearch(cwd, args) };
    if (name === "read_skill") return { output: execReadSkill(skillMap, args) };
    if (mode !== "edit" && (name === "edit_file" || name === "write_file" || name === "run_command")) {
      return { error: `Tool "${name}" is disabled in mode="${mode}".` };
    }
    if (name === "edit_file") return { output: execEditFile(cwd, args) };
    if (name === "write_file") return { output: execWriteFile(cwd, args) };
    if (name === "run_command") return { output: await execRunCommand(cwd, args) };
    return { error: `Unknown tool: ${name}` };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}
