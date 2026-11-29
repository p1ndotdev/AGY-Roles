import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  BUILTIN_VARIANTS,
  NATIVE_MODELS,
  clearContextCache,
  composeBuiltinModel,
  evictOldToolOutputs,
  formatSessionSummary,
  isNativeModel,
  listAvailableModels,
  loadConfig,
  parseModelSpec,
  resetRoles,
  resolveApiModelId,
  resolveModelName,
  runRole,
  runRoleBatch,
  setRoleEntries,
  splitEffort,
  syncMainToSettings,
  trimSessionContents,
  validateWorkspaceDir,
} from "../scripts/roles-core.mjs";
import {
  extractLatestTurnDelta,
  isContentFreeAdvisorNote,
  meetsSeverity,
  normalizeAdvisorNote,
  parseAdvisorVerdict,
  readAdvisorLog,
  redactSecrets,
  runAdvisorHook,
  runAdvisorStopHook,
} from "../scripts/advisor.mjs";
import { buildModelChoices, getThinkingChoices, stateFromConfig, stateToUpdates } from "../scripts/roles-tui.mjs";
import {
  AGY_DEFAULT_PROMPT,
  DEFAULT_ROLE_PROMPTS,
  discoverSkills,
  ensurePromptFile,
  formatSkillsCatalog,
  hasCustomPrompt,
  loadInheritedRules,
  loadRolePrompt,
  loadWatchdogFiles,
  parseSkillFrontmatter,
  resetPromptFile,
} from "../scripts/context-loader.mjs";
import { executeWorkerTool, resolveInWorkspace } from "../scripts/worker-tools.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

const SAMPLE_MODELS = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", apiModel: "gemini-4-neon", source: "builtin" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", apiModel: "gemini-4-hydrogen", source: "builtin" },
  { id: "HAPI: Claude Opus 5.5 (High)", label: "HAPI: Claude Opus 5.5 (High)", apiModel: "claude-opus-5-5", source: "external" },
  { id: "HAPI: Gemini 3.5 Flash Lite", label: "HAPI: Gemini 3.5 Flash Lite", apiModel: "gemini-3.1-flash-lite-preview", source: "external" },
];

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-roles-test-"));
  const configPath = path.join(dir, "roles.json");
  const settingsPath = path.join(dir, "settings.json");
  const workspaceDir = path.join(dir, "ws");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "AGENTS.md"), "Always keep code tiny.\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "hello.txt"), "line1\nhello world\nline3\n", "utf8");
  fs.writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        model: "Gemini 4 Neon (High)",
        customModelsConfig: {
          customModels: {
            "hapi-claude-opus-5-5": {
              label: "HAPI: Claude Opus 5.5 (High)",
              modelName: "gemini-api://claude-opus-5-5",
            },
            "hapi-gemini-3.1-flash-lite-preview": {
              label: "HAPI: Gemini 3.5 Flash Lite",
              modelName: "gemini-api://gemini-3.1-flash-lite-preview",
            },
          },
        },
      },
      null,
      2
    )
  );
  return { dir, configPath, settingsPath, workspaceDir };
}

test("splitEffort preserves colons inside external model labels", () => {
  assert.deepEqual(splitEffort("HAPI: Claude Opus 5.5 (High)"), {
    model: "HAPI: Claude Opus 5.5 (High)",
    effort: "",
  });
  assert.deepEqual(splitEffort("HAPI: Claude Opus 5.5 (High):xhigh"), {
    model: "HAPI: Claude Opus 5.5 (High)",
    effort: "xhigh",
  });
});

test("parseModelSpec handles fallbacks with efforts", () => {
  const spec = parseModelSpec("HAPI: Claude Opus 5.5 (High), gemini-4-neon-high:xhigh");
  assert.equal(spec.model, "HAPI: Claude Opus 5.5 (High)");
  assert.deepEqual(spec.fallbacks, [{ model: "gemini-4-neon-high", effort: "xhigh" }]);
});

test("resolveApiModelId maps custom labels and built-in variants to API model IDs", () => {
  const { dir, settingsPath } = makeTempEnv();
  try {
    assert.equal(resolveApiModelId("HAPI: Claude Opus 5.5 (High)", settingsPath), "claude-opus-5-5");
    assert.equal(resolveApiModelId("HAPI: Gemini 3.5 Flash Lite", settingsPath), "gemini-3.1-flash-lite-preview");
    assert.equal(resolveApiModelId("gemini-4-hydrogen-high", settingsPath), "gemini-4-hydrogen");
    assert.equal(resolveApiModelId("Gemini 4 Neon (XHigh)", settingsPath), "gemini-4-neon");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("listAvailableModels merges API models with settings customModels", async () => {
  const { dir, settingsPath } = makeTempEnv();
  try {
    const fakeFetch = async () => ({
      ok: true,
      json: async () => ({
        models: [
          { name: "models/gemini-4-hydrogen" },
          { name: "models/claude-opus-5-5" },
          { name: "models/gpt-5-codex", displayName: "GPT-5 Codex" },
        ],
      }),
    });
    const avail = await listAvailableModels({
      settingsPath,
      baseUrl: "https://example.invalid",
      apiKey: "test-key",
      fetchImpl: fakeFetch,
    });
    assert.equal(avail.apiConfigured, true);
    assert.ok(avail.external.some((m) => m.apiModel === "claude-opus-5-5"));
    assert.ok(avail.external.some((m) => m.apiModel === "gpt-5-codex"));
    assert.ok(avail.builtin.some((m) => m.id === "gemini-4-hydrogen-high"));
    assert.equal(resolveModelName("opus", avail.models).apiModel, "claude-opus-5-5");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("setRoleEntries saves config, syncs main to settings.json, and resets cleanly", async () => {
  const { dir, configPath, settingsPath } = makeTempEnv();
  try {
    const res = await setRoleEntries(
      {
        main: "opus",
        smart: "opus, gemini-4-neon-high:xhigh",
        fast: "gemini-4-hydrogen-high",
        plan: "gemini-4-neon-high",
        commit: "flash lite",
      },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );

    assert.equal(res.settingsSynced, true);
    const savedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(savedSettings.model, "HAPI: Claude Opus 5.5 (High)");

    const loaded = loadConfig(configPath);
    assert.equal(loaded.roles.smart.model, "HAPI: Claude Opus 5.5 (High)");
    assert.equal(loaded.roles.fast.model, "gemini-4-hydrogen-high");

    resetRoles("commit", { configPath });
    assert.equal(loadConfig(configPath).roles.commit.model, "");
    resetRoles("all", { configPath });
    assert.equal(loadConfig(configPath).roles.main.model, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("worker-tools enforces workspace boundary, read-only mode, and async run_command", async () => {
  const { dir, workspaceDir } = makeTempEnv();
  try {
    assert.throws(() => resolveInWorkspace(workspaceDir, "../../outside.txt"), /escapes workspace/);
    assert.ok(resolveInWorkspace(workspaceDir, "..foo").endsWith("..foo"));

    const listed = await executeWorkerTool("list_files", {}, { cwd: workspaceDir, mode: "research" });
    assert.ok(listed.output.includes("hello.txt"));

    const grepped = await executeWorkerTool("grep_search", { pattern: "hello world" }, { cwd: workspaceDir, mode: "research" });
    assert.ok(grepped.output.includes("hello.txt:2:"));

    // Nested-quantifier ReDoS pattern safely falls back to literal match without hanging.
    const redos = await executeWorkerTool("grep_search", { pattern: "(a+)+$" }, { cwd: workspaceDir, mode: "research" });
    assert.equal(redos.output, "No matches found.");

    const blockedEdit = await executeWorkerTool(
      "edit_file",
      { path: "hello.txt", target: "hello world", replacement: "changed" },
      { cwd: workspaceDir, mode: "research" }
    );
    assert.ok(blockedEdit.error.includes("disabled"));

    const okEdit = await executeWorkerTool(
      "edit_file",
      { path: "hello.txt", target: "hello world", replacement: "changed" },
      { cwd: workspaceDir, mode: "edit" }
    );
    assert.ok(okEdit.output.includes("Edited"));
    assert.ok(fs.readFileSync(path.join(workspaceDir, "hello.txt"), "utf8").includes("changed"));

    const cmdOut = await executeWorkerTool("run_command", { command: "echo ok_async" }, { cwd: workspaceDir, mode: "edit" });
    assert.ok(cmdOut.output.includes("ok_async"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncMainToSettings refuses to overwrite corrupt settings.json", () => {
  const { dir, settingsPath } = makeTempEnv();
  try {
    fs.writeFileSync(settingsPath, "{ broken json", "utf8");
    assert.throws(() => syncMainToSettings("Gemini 4 Neon (High)", settingsPath));
    assert.equal(fs.readFileSync(settingsPath, "utf8"), "{ broken json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trimSessionContents drops orphan leading model and functionResponse turns", () => {
  const trimmed = trimSessionContents(
    [
      { role: "model", parts: [{ functionCall: { name: "read_file", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "read_file", response: { output: "x" } } }] },
      { role: "user", parts: [{ text: "next question" }] },
      { role: "model", parts: [{ text: "answer" }] },
    ],
    4
  );
  assert.equal(trimmed.length, 2);
  assert.equal(trimmed[0].parts[0].text, "next question");
});

test("validateWorkspaceDir rejects relative paths, filesystem root, and home directory", () => {
  assert.throws(() => validateWorkspaceDir("relative/path"), /absolute/);
  assert.throws(() => validateWorkspaceDir(path.parse(process.cwd()).root), /filesystem root/);
  assert.throws(() => validateWorkspaceDir(os.homedir()), /home directory/);
});

test("runRole sends thinkingConfig for Gemini effort and does not replay fallbacks after edit mutation", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    await setRoleEntries(
      { fast: "gemini-4-hydrogen-high, gemini-4-neon-high" },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );

    let seenBudget = 0;
    let fallbackCalled = false;
    const fakeFetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.includes("gemini-4-neon")) {
        fallbackCalled = true;
        return { ok: true, status: 200, text: async () => "{}" };
      }
      seenBudget = body.generationConfig?.thinkingConfig?.thinkingBudget || 0;
      if (body.contents.length === 1) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ functionCall: { id: "c1", name: "edit_file", args: { path: "hello.txt", target: "hello world", replacement: "mutated" } } }],
                  },
                },
              ],
            }),
        };
      }
      return { ok: false, status: 500, text: async () => JSON.stringify({ error: { message: "boom after edit" } }) };
    };

    await assert.rejects(
      () =>
        runRole({
          role: "fast",
          prompt: "Edit hello.txt",
          mode: "edit",
          cwd: workspaceDir,
          configPath,
          settingsPath,
          baseUrl: "https://example.invalid",
          apiKey: "test-key",
          fetchImpl: fakeFetch,
        }),
      /aborted fallback/
    );
    assert.equal(seenBudget, 16384);
    assert.equal(fallbackCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runRole executes multi-turn tool loop, preserves thoughtSignature, falls back on 429, and persists session", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    await setRoleEntries(
      { smart: "HAPI: Claude Opus 5.5 (High), gemini-4-hydrogen-high" },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );

    const calls = [];
    const fakeFetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url, body });

      // First model returns 429 -> should automatically fall back to gemini-4-hydrogen.
      if (url.includes("claude-opus-5-5")) {
        return { ok: false, status: 429, text: async () => JSON.stringify({ error: { message: "rate limited" } }) };
      }

      // Second model round 1: issue read_file functionCall with thoughtSignature + id.
      if (body.contents.length === 1) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        thoughtSignature: "sig-123",
                        functionCall: { id: "call_1", name: "read_file", args: { path: "hello.txt" } },
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
            }),
        };
      }

      // Verify thoughtSignature and functionResponse.id were preserved!
      assert.equal(body.contents[1].parts[0].thoughtSignature, "sig-123");
      assert.equal(body.contents[2].parts[0].functionResponse.id, "call_1");
      assert.ok(body.contents[2].parts[0].functionResponse.response.output.includes("hello world"));
      assert.ok(body.systemInstruction.parts[0].text.includes("Always keep code tiny."));

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "Found hello world on line 2." }] } }],
            usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 12 },
          }),
      };
    };

    const res = await runRole({
      role: "smart",
      prompt: "Read hello.txt",
      mode: "research",
      cwd: workspaceDir,
      configPath,
      settingsPath,
      baseUrl: "https://example.invalid",
      apiKey: "test-key",
      fetchImpl: fakeFetch,
    });

    assert.equal(res.fallbackUsed, true);
    assert.equal(res.apiModel, "gemini-4-hydrogen");
    assert.equal(res.toolCallsCount, 1);
    assert.equal(res.response, "Found hello world on line 2.");
    assert.ok(res.conversationId);
    assert.equal(calls.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runRole reports OAuth guidance cleanly when API key is missing", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    await setRoleEntries(
      { smart: "HAPI: Claude Opus 5.5 (High)" },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );
    await assert.rejects(
      () =>
        runRole({
          role: "smart",
          prompt: "hello",
          cwd: workspaceDir,
          configPath,
          settingsPath,
          baseUrl: "",
          apiKey: "",
        }),
      /invoke_subagent/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("roles-hook launches 0-token TUI for /roles, passes /roles ask through, and handles /roles show", async () => {
  const { dir, configPath, settingsPath } = makeTempEnv();
  try {
    await setRoleEntries({ fast: "gemini-4-hydrogen-high", smart: "native:pro" }, { configPath, settingsPath, models: [...NATIVE_MODELS, ...SAMPLE_MODELS] });

    const env = {
      ...process.env,
      AGY_ROLES_CONFIG: configPath,
      AGY_SETTINGS_PATH: settingsPath,
      AGY_ROLES_NO_SPAWN_UI: "1",
    };

    const runHook = (flag, payload) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), flag], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env,
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    // Bare `/roles` and `/agy-roles:roles` intercept at 0 tokens to launch popup Terminal UI.
    const ui1 = runHook("--pre-invocation", { invocationNum: 0, lastUserInput: "/roles" });
    const ui2 = runHook("--pre-invocation", { invocationNum: 0, lastUserInput: "/agy-roles:roles" });
    assert.equal(ui1.terminationBehavior, "terminate");
    assert.equal(ui2.terminationBehavior, "terminate");
    assert.ok(ui1.injectSteps[0].systemMessage.systemMessage.includes("Terminal UI"));

    // Explicit `/roles ask` falls through to the skill's inline ask_question wizard.
    assert.deepEqual(runHook("--pre-invocation", { invocationNum: 0, lastUserInput: "/roles ask" }), {});

    const show1 = runHook("--pre-invocation", { invocationNum: 0, lastUserInput: "/roles show" });
    const show2 = runHook("--pre-invocation", { invocationNum: 0, lastUserInput: "/agy-roles:roles show" });
    assert.equal(show1.terminationBehavior, "terminate");
    assert.equal(show2.terminationBehavior, "terminate");
    assert.ok(show2.injectSteps[0].systemMessage.systemMessage.includes("Gemini 4 Hydrogen (High)"));
    assert.ok(show2.injectSteps[0].systemMessage.systemMessage.includes("Native Subagent: pro"));
    assert.equal("metadata" in show1.injectSteps[0].systemMessage, false);

    const start = runHook("--session-start", {});
    assert.ok(start.injectSteps[0].systemMessage.systemMessage.includes('smart=native:pro (use invoke_subagent Model="pro")'));

    // Malformed stdin must fail open ({}) rather than blocking user turns.
    const bad = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), "--pre-invocation"], {
      input: "{ not valid json",
      encoding: "utf8",
      env,
    });
    assert.equal(bad.status, 0);
    assert.deepEqual(JSON.parse(bad.stdout), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("native OAuth roles work without API key and reject native:* on main", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    await assert.rejects(
      () => setRoleEntries({ main: "native:pro" }, { configPath, settingsPath, models: [...NATIVE_MODELS, ...SAMPLE_MODELS] }),
      /cannot be assigned to "main"/
    );

    const saved = await setRoleEntries(
      {
        main: "gemini-4-neon:xhigh",
        smart: "native:pro",
        fast: "native:flash",
      },
      { configPath, settingsPath, models: [...NATIVE_MODELS, ...SAMPLE_MODELS] }
    );
    assert.equal(saved.config.roles.main.label, "Gemini 4 Neon (XHigh)");
    assert.equal(saved.config.roles.smart.model, "native:pro");
    assert.equal(isNativeModel(saved.config.roles.smart.model), true);
    assert.ok(formatSessionSummary(saved.config).includes('invoke_subagent Model="pro"'));

    // runRole on a native:* role returns native redirect even with empty API key.
    const res = await runRole({
      role: "smart",
      prompt: "Audit auth",
      cwd: workspaceDir,
      configPath,
      settingsPath,
      baseUrl: "",
      apiKey: "",
    });
    assert.equal(res.nativeRedirect, true);
    assert.equal(res.nativeTier, "pro");
    assert.ok(res.response.includes('invoke_subagent'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("roles-tui state round-trips native tiers, external models, and built-in thinking levels", () => {
  const { dir, settingsPath } = makeTempEnv();
  try {
    const avail = {
      native: NATIVE_MODELS,
      external: SAMPLE_MODELS.filter((m) => m.source === "external"),
      builtin: SAMPLE_MODELS.filter((m) => m.source === "builtin"),
      builtinBaseIds: ["gemini-4-neon", "gemini-4-hydrogen"],
      currentSettingsModel: "Gemini 4 Neon (High)",
    };

    const mainChoices = buildModelChoices(avail, "main");
    assert.equal(mainChoices.some((c) => c.kind === "native"), false);
    const smartChoices = buildModelChoices(avail, "smart");
    assert.equal(smartChoices[0].key, "native:pro");
    assert.deepEqual(getThinkingChoices(smartChoices[0]), ["—"]);

    const cfg = {
      version: 1,
      roles: {
        main: { model: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", effort: "xhigh", fallbacks: [] },
        smart: { model: "native:pro", label: "Native Subagent: pro", effort: "", fallbacks: [] },
        fast: { model: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", effort: "", fallbacks: [] },
        plan: { model: "HAPI: Claude Opus 5.5 (High)", label: "HAPI: Claude Opus 5.5 (High)", effort: "high", fallbacks: [] },
        commit: { model: "", label: "", effort: "", fallbacks: [] },
      },
    };

    const rows = stateFromConfig(cfg, avail, settingsPath);
    const updates = stateToUpdates(rows);
    assert.equal(updates.main.model, "gemini-4-neon-xhigh");
    assert.equal(updates.smart.model, "native:pro");
    assert.equal(updates.fast.model, "gemini-4-hydrogen-low");
    assert.equal(updates.plan.model, "HAPI: Claude Opus 5.5 (High)");
    assert.equal(updates.plan.effort, "high");
    assert.equal(updates.commit, "");
    assert.equal(composeBuiltinModel("gemini-4-neon", "xhigh").label, "Gemini 4 Neon (XHigh)");
    assert.ok(BUILTIN_VARIANTS["gemini-4-neon"].tiers.includes("xhigh"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-server speaks JSON-RPC 2.0 for initialize, tools/list, set_roles, and list_roles", async () => {
  const { dir, configPath, settingsPath } = makeTempEnv();
  try {
    const child = spawn(process.execPath, [path.join(ROOT, "scripts", "mcp-server.mjs")], {
      env: {
        ...process.env,
        AGY_ROLES_CONFIG: configPath,
        AGY_SETTINGS_PATH: settingsPath,
        GOOGLE_GEMINI_BASE_URL: "",
        GEMINI_API_KEY: "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buf = "";
    const waiters = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w(msg);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve) => {
        waiters.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const init = await rpc(1, "initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.name, "agy-roles");

    const list = await rpc(2, "tools/list");
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ["list_roles", "run_role", "set_roles"]);

    const setRes = await rpc(3, "tools/call", {
      name: "set_roles",
      arguments: { roles: { fast: "gemini-4-hydrogen-high", smart: "HAPI: Claude Opus 5.5 (High)" } },
    });
    assert.equal(Boolean(setRes.result.isError), false);

    const getRes = await rpc(4, "tools/call", {
      name: "list_roles",
      arguments: { include_models: false },
    });
    const parsed = JSON.parse(getRes.result.content[0].text);
    assert.equal(parsed.roles.fast.model, "gemini-4-hydrogen-high");
    assert.equal(parsed.roles.smart.model, "HAPI: Claude Opus 5.5 (High)");
    assert.equal(parsed.options.inheritRules, true);
    assert.equal(parsed.options.inheritSkills, true);

    child.stdin.end();
    await new Promise((resolve) => child.on("close", resolve));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("context-loader inherits global/plugin/workspace rules, discovers skills, and supports read_skill + custom prompts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ctx-test-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const ws = path.join(tmp, "ws");
    const cfgPath = path.join(tmp, "plugin_data", "roles.json");

    // Global rule (ponytail)
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "rules"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".gemini", "config", "rules", "ponytail.md"), "Be lazy senior dev.\n");

    // Enabled plugin rule (caveman) + disabled plugin + skipped host-only plugin (agy-fast)
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "plugins", "caveman", "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "config", "plugins", "caveman", "rules", "AGENTS.md"),
      "Respond terse caveman.\n"
    );
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast", "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast", "rules", "AGENTS.md"),
      "HOST ONLY MCP RULE\n"
    );
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "plugins", "disabled-plug", "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "config", "plugins", "disabled-plug", "plugin.json"),
      JSON.stringify({ name: "disabled-plug", disabled: true })
    );
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "config", "plugins", "disabled-plug", "rules", "AGENTS.md"),
      "DISABLED RULE\n"
    );

    // Workspace rule + workspace skill overriding global skill
    fs.mkdirSync(path.join(ws, ".agents", "skills", "demo-skill", "references"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "Repo rule here.\n");
    fs.writeFileSync(
      path.join(ws, ".agents", "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: >-\n  Workspace override skill\n  spanning two lines.\n---\n# Demo Body\nFollow step 1.\n"
    );
    fs.writeFileSync(path.join(ws, ".agents", "skills", "demo-skill", "references", "ref.md"), "Extra ref\n");

    // Global skill in ~/.agents/skills
    fs.mkdirSync(path.join(fakeHome, ".agents", "skills", "golang-testing"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".agents", "skills", "golang-testing", "SKILL.md"),
      "---\nname: golang-testing\ndescription: Table-driven Go tests.\n---\nUse t.Run.\n"
    );

    // Verify inherited rules include ponytail, caveman, workspace, and skip agy-fast & disabled-plug.
    const rules = loadInheritedRules(ws, { homeDir: fakeHome });
    assert.ok(rules.includes("Be lazy senior dev."));
    assert.ok(rules.includes("Respond terse caveman."));
    assert.ok(rules.includes("Repo rule here."));
    assert.equal(rules.includes("HOST ONLY MCP RULE"), false);
    assert.equal(rules.includes("DISABLED RULE"), false);

    // Verify skill discovery, frontmatter parsing, catalog formatting, and read_skill sandbox.
    const fm = parseSkillFrontmatter("---\nname: x\ndescription: >-\n  a\n  b\n---\nbody");
    assert.equal(fm.description, "a b");

    const skillMap = discoverSkills(ws, { homeDir: fakeHome });
    assert.equal(skillMap.size, 2);
    assert.equal(skillMap.get("demo-skill").source, "workspace");
    assert.ok(formatSkillsCatalog(skillMap).includes("golang-testing: Table-driven Go tests."));

    const readMain = await executeWorkerTool("read_skill", { name: "demo-skill" }, { cwd: ws, mode: "research", skillMap });
    assert.ok(readMain.output.includes("Follow step 1."));
    const readRef = await executeWorkerTool(
      "read_skill",
      { name: "demo-skill", file: "references/ref.md" },
      { cwd: ws, mode: "research", skillMap }
    );
    assert.ok(readRef.output.includes("Extra ref"));
    const readEscape = await executeWorkerTool(
      "read_skill",
      { name: "demo-skill", file: "../../../../secret.txt" },
      { cwd: ws, mode: "research", skillMap }
    );
    assert.ok(readEscape.error.includes("escapes workspace"));

    // Verify editable per-role, agy, & global prompt lifecycle.
    assert.equal(hasCustomPrompt(cfgPath, "fast"), false);
    assert.equal(loadRolePrompt(cfgPath, "fast", "default").rolePrompt, DEFAULT_ROLE_PROMPTS.fast);
    assert.equal(loadRolePrompt(cfgPath, "fast", "agy").rolePrompt, AGY_DEFAULT_PROMPT);
    const pFile = ensurePromptFile(cfgPath, "fast");
    fs.writeFileSync(pFile, "Custom fast worker prompt.\n", "utf8");
    const gFile = ensurePromptFile(cfgPath, "global");
    fs.writeFileSync(gFile, "Always reply in Vietnamese.\n", "utf8");
    assert.equal(hasCustomPrompt(cfgPath, "fast"), true);
    const loaded = loadRolePrompt(cfgPath, "fast", "custom");
    assert.equal(loaded.isCustom, true);
    assert.ok(loaded.text.includes("Custom fast worker prompt."));
    assert.ok(loaded.text.includes("Always reply in Vietnamese."));
    resetPromptFile(cfgPath, "fast");
    assert.equal(hasCustomPrompt(cfgPath, "fast"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("roles-hook handles /roles prompt and /roles inherit commands at 0 tokens", () => {
  const { dir, configPath, settingsPath } = makeTempEnv();
  try {
    const env = {
      ...process.env,
      AGY_ROLES_CONFIG: configPath,
      AGY_SETTINGS_PATH: settingsPath,
      AGY_ROLES_NO_SPAWN_UI: "1",
    };
    const runHook = (input) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), "--pre-invocation"], {
        input: JSON.stringify({ invocationNum: 0, lastUserInput: input }),
        encoding: "utf8",
        env,
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const editRes = runHook("/roles prompt fast");
    assert.equal(editRes.terminationBehavior, "terminate");
    assert.ok(editRes.injectSteps[0].systemMessage.systemMessage.includes("fast"));
    assert.equal(hasCustomPrompt(configPath, "fast"), true);

    const showRes = runHook("/roles prompt show fast");
    assert.equal(showRes.terminationBehavior, "terminate");
    assert.ok(showRes.injectSteps[0].systemMessage.systemMessage.includes("custom"));

    const resetRes = runHook("/roles prompt reset fast");
    assert.equal(resetRes.terminationBehavior, "terminate");
    assert.equal(hasCustomPrompt(configPath, "fast"), false);

    const modeRes = runHook("/roles prompt mode fast agy");
    assert.equal(modeRes.terminationBehavior, "terminate");
    assert.equal(loadConfig(configPath).roles.fast.promptMode, "agy");

    const delRes = runHook("/roles delegation eager");
    assert.equal(delRes.terminationBehavior, "terminate");
    assert.equal(loadConfig(configPath).options.delegation, "eager");
    assert.ok(delRes.injectSteps[0].systemMessage.systemMessage.includes("Delegation: `eager`"));

    const inhOff = runHook("/roles inherit skills off");
    assert.equal(inhOff.terminationBehavior, "terminate");
    assert.equal(loadConfig(configPath).options.inheritSkills, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("roles-hook live-syncs mid-session role changes on the next normal turn without restarting agy", async () => {
  const { dir, configPath, settingsPath } = makeTempEnv();
  try {
    await setRoleEntries({ fast: "gemini-4-hydrogen-high" }, { configPath, settingsPath, models: [...NATIVE_MODELS, ...SAMPLE_MODELS] });
    const env = {
      ...process.env,
      AGY_ROLES_CONFIG: configPath,
      AGY_SETTINGS_PATH: settingsPath,
    };
    const runHook = (flag, payload) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), flag], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env,
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const convId = "conv-live-sync-1";
    const start = runHook("--session-start", { conversationId: convId });
    assert.ok(start.injectSteps[0].systemMessage.systemMessage.includes("fast=Gemini 4 Hydrogen (High)"));

    // Unchanged turn must stay silent (0 tokens added).
    assert.deepEqual(runHook("--pre-invocation", { conversationId: convId, invocationNum: 0, lastUserInput: "hello" }), {});

    // User changes role mid-session via popup TUI or /roles set.
    await setRoleEntries({ fast: "native:flash" }, { configPath, settingsPath, models: [...NATIVE_MODELS, ...SAMPLE_MODELS] });

    // Very next normal turn injects [agy-roles updated] without terminating.
    const next = runHook("--pre-invocation", { conversationId: convId, invocationNum: 0, lastUserInput: "fix bug" });
    assert.equal(next.terminationBehavior, undefined);
    assert.ok(next.injectSteps[0].systemMessage.systemMessage.includes("[agy-roles updated]"));
    assert.ok(next.injectSteps[0].systemMessage.systemMessage.includes("fast=native:flash"));

    // Following turn with no further change stays silent again.
    assert.deepEqual(runHook("--pre-invocation", { conversationId: convId, invocationNum: 0, lastUserInput: "next msg" }), {});

    // Changing delegation mode mid-session also triggers immediate live sync!
    runHook("--pre-invocation", { conversationId: convId, invocationNum: 0, lastUserInput: "/roles delegation always" });
    const afterDel = runHook("--pre-invocation", { conversationId: convId, invocationNum: 0, lastUserInput: "refactor module" });
    assert.equal(afterDel.terminationBehavior, undefined);
    assert.ok(afterDel.injectSteps[0].systemMessage.systemMessage.includes("Delegation=always"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("advisor parses transcript delta, respects loop/mode/severity/dedup guards, and returns continue advisory", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    // Configure smart only (advisor unset -> should fall back to smart).
    await setRoleEntries(
      { smart: "HAPI: Claude Opus 5.5 (High)" },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );

    const transcriptPath = path.join(dir, "transcript.jsonl");
    const makeTranscript = (withEdit) => {
      const lines = [
        { type: "USER_INPUT", content: "<USER_REQUEST>\nFix auth bug\n</USER_REQUEST>" },
        withEdit
          ? { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: "auth.js" } }] }
          : { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "auth.js" } }] },
        { type: "PLANNER_RESPONSE", content: "Done, fixed auth.js." },
      ];
      fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    };

    makeTranscript(true);
    const delta = extractLatestTurnDelta(transcriptPath);
    assert.equal(delta.hadEdits, true);
    assert.equal(delta.userText, "Fix auth bug");
    assert.ok(delta.brief.includes("edit_file(auth.js)"));
    assert.ok(delta.brief.includes("Use read-only tools"));

    assert.deepEqual(parseAdvisorVerdict('```json\n{"verdict":"concern","note":"Missing null check"}\n```'), {
      verdict: "concern",
      note: "Missing null check",
    });
    assert.equal(meetsSeverity("nit", "concern"), false);
    assert.equal(meetsSeverity("concern", "concern"), true);
    assert.equal(meetsSeverity("blocker", "concern"), true);

    let fetchCalls = 0;
    const fakeFetch = async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [
              { content: { role: "model", parts: [{ text: '{"verdict":"concern","note":"Missing null check in auth.js"}' }] } },
            ],
          }),
      };
    };

    const basePayload = {
      conversationId: "conv-adv-1",
      transcriptPath,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      cwd: workspaceDir,
    };
    const commonOpts = {
      configPath,
      settingsPath,
      baseUrl: "https://example.invalid",
      apiKey: "test-key",
      fetchImpl: fakeFetch,
    };

    // 1) Off by default -> silent, 0 API calls.
    assert.deepEqual(await runAdvisorStopHook(basePayload, commonOpts), {});
    assert.equal(fetchCalls, 0);

    // 2) Enable edits mode via hook command (0 tokens).
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), "--pre-invocation"], {
      input: JSON.stringify({ invocationNum: 0, lastUserInput: "/roles advisor edits" }),
      encoding: "utf8",
      env: { ...process.env, AGY_ROLES_CONFIG: configPath, AGY_SETTINGS_PATH: settingsPath },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadConfig(configPath).options.advisorMode, "edits");

    // 3) continuationActive=true -> loop guard prevents second interrupt.
    assert.deepEqual(await runAdvisorStopHook({ ...basePayload, continuationActive: true }, commonOpts), {});
    assert.equal(fetchCalls, 0);

    // 4) Non-edit turn (including read-only run_command) under advisorMode="edits" -> skipped with 0 API calls.
    makeTranscript(false);
    assert.deepEqual(await runAdvisorStopHook(basePayload, commonOpts), {});
    assert.equal(fetchCalls, 0);

    fs.writeFileSync(
      transcriptPath,
      [
        { type: "USER_INPUT", content: "<USER_REQUEST>\nCheck git status\n</USER_REQUEST>" },
        { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }] },
        { type: "PLANNER_RESPONSE", content: "Clean." },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
      "utf8"
    );
    const cmdDelta = extractLatestTurnDelta(transcriptPath);
    assert.equal(cmdDelta.hadEdits, false);
    assert.ok(cmdDelta.brief.includes("Do not call any tools"));
    assert.equal(cmdDelta.brief.includes("Use read-only tools"), false);
    assert.deepEqual(await runAdvisorStopHook(basePayload, commonOpts), {});
    assert.equal(fetchCalls, 0);

    // 5) Edit turn -> calls advisor (falling back to smart) and returns continue + <advisory>.
    makeTranscript(true);
    const out1 = await runAdvisorStopHook(basePayload, commonOpts);
    assert.equal(fetchCalls, 1);
    assert.equal(out1.decision, "continue");
    assert.ok(out1.reason.includes('severity="concern"'));
    assert.ok(out1.reason.includes("Missing null check in auth.js"));

    // 6) Same user turn reviewed again -> blocked by 1-review-per-turn loop guard.
    const out2 = await runAdvisorStopHook(basePayload, commonOpts);
    assert.deepEqual(out2, {});
    assert.equal(fetchCalls, 1);

    // 7) PostInvocation emits visible "advisor (...): ..." line even when verdict="ok" (without force_continue) and logs to advisor.log.
    const tr2 = path.join(dir, "transcript2.jsonl");
    fs.writeFileSync(
      tr2,
      [
        { step_index: 10, type: "USER_INPUT", content: "<USER_REQUEST>\nRefactor auth\n</USER_REQUEST>" },
        { step_index: 11, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: "auth.js" } }] },
        { step_index: 12, type: "PLANNER_RESPONSE", content: "Refactored auth.js." },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
      "utf8"
    );
    const okFetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            { content: { role: "model", parts: [{ text: '{"verdict":"ok","note":"Đã check auth.js — ổn."}' }] } },
          ],
        }),
    });
    const postOut = await runAdvisorHook(
      { conversationId: "conv-adv-2", transcriptPath: tr2, cwd: workspaceDir },
      { ...commonOpts, event: "post-invocation", fetchImpl: okFetch }
    );
    assert.equal(postOut.terminationBehavior, "");
    assert.ok(postOut.injectSteps[0].systemMessage.systemMessage.startsWith("advisor (ok · "));
    assert.ok(postOut.injectSteps[0].systemMessage.systemMessage.includes("Đã check auth.js — ổn."));
    assert.ok(readAdvisorLog(configPath, 10).length >= 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evictOldToolOutputs compacts old large tool outputs while keeping recent 2 tool turns intact", () => {
  const big = "x".repeat(900);
  const contents = [
    { role: "user", parts: [{ text: "start" }] },
    { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: big } } }] },
    { role: "model", parts: [{ functionCall: { id: "c2", name: "read_file", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "c2", name: "read_file", response: { output: big } } }] },
    { role: "model", parts: [{ functionCall: { id: "c3", name: "read_file", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "c3", name: "read_file", response: { output: big } } }] },
  ];
  const compacted = evictOldToolOutputs(contents, { keepRecentToolTurns: 2, maxChars: 600 });
  assert.ok(compacted[2].parts[0].functionResponse.response.output.includes("compacted"));
  assert.equal(compacted[2].parts[0].functionResponse.id, "c1");
  assert.equal(compacted[4].parts[0].functionResponse.response.output, big);
  assert.equal(compacted[6].parts[0].functionResponse.response.output, big);
});

test("runRoleBatch runs tasks in parallel, isolates failures, and context cache works cleanly", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    clearContextCache();
    await setRoleEntries(
      { fast: "native:flash", smart: "HAPI: Claude Opus 5.5 (High)" },
      { configPath, settingsPath, models: [...NATIVE_MODELS, ...SAMPLE_MODELS] }
    );

    const results = await runRoleBatch(
      [
        { role: "fast", prompt: "inspect", label: "fast-native" },
        { role: "smart", prompt: "review", label: "smart-no-key" },
      ],
      { cwd: workspaceDir, configPath, settingsPath, baseUrl: "", apiKey: "" }
    );
    assert.equal(results.length, 2);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].result.nativeRedirect, true);
    assert.equal(results[1].ok, false);
    assert.ok(results[1].error.includes("invoke_subagent"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled statusline shows advisor, context bar, auto-detects ponytail/caveman, and /roles statusline on|off works", () => {
  const require = createRequire(import.meta.url);
  const statusline = require("../scripts/statusline.js");
  const { dir, configPath, settingsPath } = makeTempEnv();
  try {
    const fakeHome = path.join(dir, "home");
    const rolesDir = path.dirname(configPath);
    const statePath = path.join(dir, "mode-state.json");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({ version: 1, options: { advisorMode: "always" }, roles: {} })
    );
    fs.writeFileSync(
      path.join(rolesDir, "advisor.log"),
      JSON.stringify({ ts: "2026-11-29T00:00:00Z", verdict: "ok", note: "good" }) + "\n"
    );

    const payload = {
      terminal_width: 120,
      context_window: { used_percentage: 42, context_window_size: 1_000_000 },
    };

    // Clean machine without ponytail/caveman -> shows ADVISOR + context bar only.
    const cleanOut = statusline.renderStatusLine(payload, statePath, rolesDir, fakeHome);
    assert.ok(cleanOut.includes("[ADVISOR:ALWAYS·OK]"));
    assert.ok(cleanOut.includes("42%"));
    assert.ok(cleanOut.includes("(420k/1M)"));
    assert.equal(cleanOut.includes("PONYTAIL"), false);
    assert.equal(cleanOut.includes("CAVEMAN"), false);

    // Machine with ponytail + caveman -> shows all three badges + context bar.
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "rules"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".gemini", "config", "rules", "ponytail.md"), "rule\n");
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "plugins", "caveman"), { recursive: true });
    const fullOut = statusline.renderStatusLine(payload, statePath, rolesDir, fakeHome);
    assert.ok(fullOut.includes("[PONYTAIL:FULL]"));
    assert.ok(fullOut.includes("[CAVEMAN]"));
    assert.ok(fullOut.includes("[ADVISOR:ALWAYS·OK]"));

    // Hook `/roles statusline on` & `off` updates settings.json at 0 tokens.
    const env = { ...process.env, AGY_ROLES_CONFIG: configPath, AGY_SETTINGS_PATH: settingsPath };
    const onRes = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), "--pre-invocation"], {
      input: JSON.stringify({ invocationNum: 0, lastUserInput: "/roles statusline on" }),
      encoding: "utf8",
      env,
    });
    assert.equal(onRes.status, 0, onRes.stderr);
    const sOn = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(sOn.statusLine.type, "command");
    assert.ok(sOn.statusLine.command.includes("statusline.js"));

    const offRes = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), "--pre-invocation"], {
      input: JSON.stringify({ invocationNum: 0, lastUserInput: "/roles statusline off" }),
      encoding: "utf8",
      env,
    });
    assert.equal(offRes.status, 0, offRes.stderr);
    const sOff = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(sOff.statusLine, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("statusline CLI exits 0 even if stdin pipe stays open without EOF", async () => {
  const child = spawn(process.execPath, [path.join(ROOT, "scripts", "statusline.js")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGY_STATUSLINE_STDIN_TIMEOUT_MS: "150" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
  child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
  // Intentionally do NOT close child.stdin to simulate a stalled Windows pipe.
  const code = await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      child.kill();
      reject(new Error("statusline hung on open stdin"));
    }, 3000);
    child.on("exit", (c) => {
      clearTimeout(t);
      resolve(c);
    });
  });
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes("ADVISOR"));
});

test("runRole sends toolConfig NONE on Gemini final wrap-up round to prevent UNEXPECTED_TOOL_CALL", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    await setRoleEntries(
      { advisor: "gemini-4-hydrogen-high" },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );

    const bodies = [];
    const fakeFetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      bodies.push(body);
      if (bodies.length === 1) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "hello.txt" } } }],
                  },
                },
              ],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: '{"verdict":"ok","note":"checked"}' }] } }],
          }),
      };
    };

    const res = await runRole({
      role: "advisor",
      prompt: "Review hello.txt",
      mode: "research",
      cwd: workspaceDir,
      maxToolRounds: 1,
      configPath,
      settingsPath,
      baseUrl: "https://example.invalid",
      apiKey: "test-key",
      fetchImpl: fakeFetch,
    });

    assert.equal(bodies.length, 2);
    assert.ok(Array.isArray(bodies[0].tools) && bodies[0].tools.length > 0);
    assert.equal(bodies[0].toolConfig, undefined);
    assert.ok(Array.isArray(bodies[1].tools) && bodies[1].tools.length > 0);
    assert.equal(bodies[1].toolConfig?.functionCallingConfig?.mode, "NONE");
    assert.equal(res.response, '{"verdict":"ok","note":"checked"}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("advisor skips pending background tasks, redacts tool outputs, filters filler, enforces severity dedupe, immuneTurns, and WATCHDOG.md", async () => {
  const { dir, configPath, settingsPath, workspaceDir } = makeTempEnv();
  try {
    await setRoleEntries(
      { advisor: "gemini-4-hydrogen-high" },
      { configPath, settingsPath, models: SAMPLE_MODELS }
    );
    const env = { ...process.env, AGY_ROLES_CONFIG: configPath, AGY_SETTINGS_PATH: settingsPath };
    const runHook = (input) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "roles-hook.mjs"), "--pre-invocation"], {
        input: JSON.stringify({ invocationNum: 0, lastUserInput: input }),
        encoding: "utf8",
        env,
      });
      assert.equal(r.status, 0, r.stderr);
    };
    runHook("/roles advisor always");
    runHook("/roles advisor immune 2");
    assert.equal(loadConfig(configPath).options.advisorImmuneTurns, 2);

    // Emission guard & secret redaction helpers.
    assert.equal(normalizeAdvisorNote("  *Stop!*  "), "stop");
    assert.equal(isContentFreeAdvisorNote("No issue; continue."), true);
    assert.equal(isContentFreeAdvisorNote("LGTM!"), true);
    assert.equal(isContentFreeAdvisorNote("Missing await on file write loses data."), false);
    const redacted = redactSecrets("api_key=AIzaSyA1234567890123456789012345 Bearer secret_tok_1234567890 sk-abcdefgh1234567890");
    assert.equal(redacted.includes("AIzaSy"), false);
    assert.equal(redacted.includes("secret_tok_"), false);
    assert.equal(redacted.includes("sk-abcdefgh"), false);

    // WATCHDOG.md discovery order: user -> repo ancestor -> nested cwd leaf.
    const repoRoot = path.join(workspaceDir, "repo");
    const subDir = path.join(repoRoot, "packages", "app");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(path.join(subDir, ".agents", "rules"), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(configPath), "WATCHDOG.md"), "USER_WATCHDOG_RULE\n");
    fs.writeFileSync(path.join(repoRoot, "WATCHDOG.md"), "ROOT_WATCHDOG_RULE\n");
    fs.writeFileSync(path.join(subDir, "WATCHDOG.md"), "LEAF_WATCHDOG_RULE\n");
    fs.writeFileSync(path.join(subDir, ".agents", "rules", "local.md"), "LOCAL_WORKSPACE_RULE\n");

    const wd = loadWatchdogFiles(subDir, configPath, { homeDir: dir });
    assert.ok(wd.indexOf("USER_WATCHDOG_RULE") < wd.indexOf("ROOT_WATCHDOG_RULE"));
    assert.ok(wd.indexOf("ROOT_WATCHDOG_RULE") < wd.indexOf("LEAF_WATCHDOG_RULE"));

    // 1) Pending background task -> skipped without burning the turn-reviewed guard; once finished -> reviewed!
    const trPath = path.join(dir, "bg-transcript.jsonl");
    const bgLines = [
      { step_index: 10, type: "USER_INPUT", content: "<USER_REQUEST>\nClone repo\n</USER_REQUEST>" },
      { step_index: 11, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "git clone ..." } }] },
      {
        step_index: 12,
        type: "GENERIC",
        status: "RUNNING",
        content: "Created At: 2026-11-30\nTool is running as a background task with task id: conv-bg/task-12\nCloning...",
      },
      { step_index: 13, type: "PLANNER_RESPONSE", content: "Cloning in background..." },
    ];
    fs.writeFileSync(trPath, bgLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    assert.equal(extractLatestTurnDelta(trPath).hasPendingBackgroundTask, true);

    let capturedSystem = "";
    let nextResponse = '{"verdict":"blocker","note":"Stop."}';
    let fetchCount = 0;
    const fakeFetch = async (_url, opts) => {
      fetchCount += 1;
      const body = JSON.parse(opts.body);
      capturedSystem = body.systemInstruction?.parts?.[0]?.text || "";
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: nextResponse }] } }] }),
      };
    };

    const common = { configPath, settingsPath, baseUrl: "https://example.invalid", apiKey: "k", fetchImpl: fakeFetch };
    const skippedBg = await runAdvisorHook({ conversationId: "conv-omp-1", transcriptPath: trPath, cwd: subDir }, common);
    assert.deepEqual(skippedBg, {});
    assert.equal(fetchCount, 0);

    // Background task finishes + tool output with secret -> now reviewed on the SAME userStepIndex (10)!
    bgLines.push(
      {
        step_index: 14,
        type: "SYSTEM_MESSAGE",
        content: 'Task id "conv-bg/task-12" finished with result:\nCommand exited with code 0.',
      },
      {
        step_index: 15,
        type: "GENERIC",
        content: "Created At: 2026-11-30\nTests passed: 25/25\napi_key=AIzaSySecretKey123456789012345",
      },
      { step_index: 16, type: "PLANNER_RESPONSE", content: "Cloned and checked." }
    );
    fs.writeFileSync(trPath, bgLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const resolvedDelta = extractLatestTurnDelta(trPath);
    assert.equal(resolvedDelta.hasPendingBackgroundTask, false);
    assert.ok(resolvedDelta.brief.includes("Tests passed: 25/25"));
    assert.equal(resolvedDelta.brief.includes("AIzaSySecretKey"), false);

    // Secrets in USER_INPUT or PLANNER_RESPONSE are also redacted across the full brief.
    const secTr = path.join(dir, "sec-transcript.jsonl");
    fs.writeFileSync(
      secTr,
      [
        { step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nUse sk-usersecret1234567890\n</USER_REQUEST>" },
        { step_index: 2, type: "PLANNER_RESPONSE", content: "Done with Bearer resp_secret_token_99999" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n"
    );
    const secBrief = extractLatestTurnDelta(secTr).brief;
    assert.equal(secBrief.includes("sk-usersecret"), false);
    assert.equal(secBrief.includes("resp_secret_token"), false);

    // Content-free filler ("Stop.") even marked as blocker must downgrade to ok (no force_continue).
    const fillerRes = await runAdvisorHook({ conversationId: "conv-omp-1", transcriptPath: trPath, cwd: subDir }, common);
    assert.equal(fetchCount, 1);
    assert.equal(fillerRes.terminationBehavior, "");
    assert.ok(fillerRes.injectSteps[0].systemMessage.systemMessage.startsWith("advisor (ok · "));
    assert.ok(capturedSystem.includes("LEAF_WATCHDOG_RULE"));
    assert.ok(capturedSystem.includes("LOCAL_WORKSPACE_RULE"));

    // 2) Turn 2: real concern interrupts (sets lastInterruptTurn).
    const writeTurn = (stepIdx, text) => {
      const p = path.join(dir, `t-${stepIdx}.jsonl`);
      fs.writeFileSync(
        p,
        [
          { step_index: stepIdx, type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
          { step_index: stepIdx + 1, type: "PLANNER_RESPONSE", content: "Done." },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n"
      );
      return p;
    };

    nextResponse = '{"verdict":"concern","note":"Missing null check in parser."}';
    const t2 = await runAdvisorHook({ conversationId: "conv-omp-1", transcriptPath: writeTurn(20, "Edit 1"), cwd: subDir }, common);
    assert.equal(t2.terminationBehavior, "force_continue");

    // 3) Turn 3 (within immuneTurns=2): different concern is downgraded to visible non-interrupting note (cooldown).
    nextResponse = '{"verdict":"concern","note":"Different warning during cooldown."}';
    const t3 = await runAdvisorHook({ conversationId: "conv-omp-1", transcriptPath: writeTurn(30, "Edit 2"), cwd: subDir }, common);
    assert.equal(t3.terminationBehavior, "");

    // 4) Turn 4 (still within immuneTurns=2): SAME note from Turn 2 escalated from concern -> blocker STILL interrupts!
    nextResponse = '{"verdict":"blocker","note":"Missing null check in parser!"}';
    const t4 = await runAdvisorHook({ conversationId: "conv-omp-1", transcriptPath: writeTurn(40, "Edit 3"), cwd: subDir }, common);
    assert.equal(t4.terminationBehavior, "force_continue");

    // 5) Turn 5: repeating that SAME blocker note is deduped (rank 3 <= 3 -> no interrupt).
    nextResponse = '{"verdict":"blocker","note":"Missing null check in parser."}';
    const t5 = await runAdvisorHook({ conversationId: "conv-omp-1", transcriptPath: writeTurn(50, "Edit 4"), cwd: subDir }, common);
    assert.equal(t5.terminationBehavior, "");

    // 6) Non-Gemini model emitting a mutating tool call on final round (round >= maxToolRounds) must NOT execute it.
    await setRoleEntries({ smart: "HAPI: Claude Opus 5.5 (High)" }, { configPath, settingsPath, models: SAMPLE_MODELS });
    const overBudgetFetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "c99", name: "edit_file", args: { path: "hello.txt", target: "hello world", replacement: "SHOULD_NOT_WRITE" } } }],
              },
            },
          ],
        }),
    });
    await assert.rejects(
      () =>
        runRole({
          role: "smart",
          prompt: "Edit hello.txt",
          mode: "edit",
          cwd: workspaceDir,
          maxToolRounds: 0,
          configPath,
          settingsPath,
          baseUrl: "https://example.invalid",
          apiKey: "k",
          fetchImpl: overBudgetFetch,
        }),
      /Exceeded max tool rounds/
    );
    assert.equal(fs.readFileSync(path.join(workspaceDir, "hello.txt"), "utf8").includes("SHOULD_NOT_WRITE"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
