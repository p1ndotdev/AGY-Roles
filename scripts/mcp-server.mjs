import {
  ROLE_DEFS,
  ROLE_NAMES,
  formatRolesMarkdown,
  getConfigPath,
  getCustomModelMap,
  getPromptsDir,
  hasCustomPrompt,
  listAvailableModels,
  loadConfig,
  runRole,
  runRoleBatch,
  setRoleEntries,
} from "./roles-core.mjs";

const SERVER_INFO = {
  name: "agy-roles",
  version: "0.6.2",
};

const TOOLS = [
  {
    name: "list_roles",
    description:
      "List current model role assignments (main, smart, fast, plan, commit) and available models from `$GOOGLE_GEMINI_BASE_URL/v1beta/models` + `settings.json` (grouped into external/custom API models and built-in models). Call this first during `/roles` setup.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_models: {
          type: "boolean",
          description: "Whether to include available models (default true).",
        },
      },
    },
  },
  {
    name: "set_roles",
    description:
      "Save one or more role-to-model mappings (main, smart, fast, plan, commit). Accepts model ID, label, unique substring, optional `:effort` suffix, or comma-separated fallbacks. Setting `main` also syncs `~/.gemini/antigravity-cli/settings.json` for new sessions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roles"],
      properties: {
        roles: {
          type: "object",
          description:
            "Map of role name (main, smart, fast, plan, commit, advisor) to model spec string (e.g. 'native:pro', 'gemini-4-neon-high:xhigh', 'Provider: Model Name', 'primary, fallback', or '' to clear).",
          additionalProperties: false,
          properties: {
            main: { type: "string" },
            smart: { type: "string" },
            fast: { type: "string" },
            plan: { type: "string" },
            commit: { type: "string" },
            advisor: { type: "string" },
          },
        },
        allow_unknown: {
          type: "boolean",
          description: "Allow saving a model string not found in available models (default false).",
        },
      },
    },
  },
  {
    name: "run_role",
    description:
      "Delegate one task (role + prompt) OR batch 2–8 independent tasks concurrently (`tasks: [...]`) in ONE MCP call to configured roles (`smart`, `fast`, `plan`, `commit`, `advisor`, `main`) over `$GOOGLE_GEMINI_BASE_URL` with workspace tools, inherited rules/skills, tool-result eviction, and fallback. Always pass `cwd` as the active workspace path.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        role: {
          type: "string",
          enum: ROLE_NAMES,
          description: "Target role for a single task (omit when using `tasks` batch).",
        },
        prompt: {
          type: "string",
          description: "Clear, self-contained task prompt (omit when using `tasks` batch).",
        },
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          description:
            "Batch 1–8 independent tasks to run in parallel inside ONE MCP call (avoids N× MCP check latency).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["role", "prompt"],
            properties: {
              role: { type: "string", enum: ROLE_NAMES },
              prompt: { type: "string" },
              label: { type: "string", description: "Optional short label for the batch output section." },
              mode: { type: "string", enum: ["research", "edit", "plan"] },
              cwd: { type: "string" },
              conversation_id: { type: "string" },
              timeout_seconds: { type: "integer", minimum: 15, maximum: 600 },
            },
          },
        },
        mode: {
          type: "string",
          enum: ["research", "edit", "plan"],
          description:
            "Execution mode: 'research' (read-only analysis, default), 'edit' (allows editing workspace files and running commands), or 'plan' (read-only planning).",
        },
        cwd: {
          type: "string",
          description: "Absolute working directory for the delegated task(s) (pass active workspace path).",
        },
        conversation_id: {
          type: "string",
          description: "Optional conversation_id returned by a previous run_role call to continue that worker's conversation.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 15,
          maximum: 600,
          description: "Timeout in seconds (default 120, max 600).",
        },
      },
    },
  },
];

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolOk(text) {
  return { content: [{ type: "text", text }] };
}

function toolErr(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function pickRecommendedBuiltin(builtin) {
  const preferredIds = [
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-carbon-high",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-low",
  ];
  const byId = new Map(builtin.map((m) => [m.id, m]));
  const picked = preferredIds.map((id) => byId.get(id)).filter(Boolean);
  if (picked.length > 0) return picked;
  return builtin.slice(0, 6);
}

function formatSingleRoleResult(res) {
  const metaParts = [
    `role=${res.role}`,
    `model=${res.model}`,
    `api=${res.apiModel}`,
    `mode=${res.mode}`,
  ];
  if (res.nativeRedirect) metaParts.push(`native_tier=${res.nativeTier}`);
  if (res.effort) metaParts.push(res.effortIgnored ? `effort=${res.effort}(ignored)` : `effort=${res.effort}`);
  if (res.fallbackUsed) metaParts.push("fallback=true");
  if (res.toolCallsCount) metaParts.push(`tools=${res.toolCallsCount}`);
  if (res.durationSeconds != null) metaParts.push(`duration=${Number(res.durationSeconds).toFixed(2)}s`);
  if (res.usage?.total_tokens != null) {
    const cache = res.usage.cache_read_tokens ? `, cache=${res.usage.cache_read_tokens}` : "";
    metaParts.push(`tokens=${res.usage.total_tokens}${cache}`);
  }
  if (res.conversationId) metaParts.push(`conversation_id=${res.conversationId}`);
  return `[${metaParts.join(" | ")}]\n\n${res.response}`;
}

async function handleToolCall(name, args) {
  const params = args && typeof args === "object" ? args : {};

  if (name === "list_roles") {
    const config = loadConfig();
    const { currentModel } = getCustomModelMap();
    const includeModels = params.include_models !== false;
    const payload = {
      config_path: getConfigPath(),
      prompts_dir: getPromptsDir(getConfigPath()),
      options: config.options,
      current_settings_model: currentModel,
      roles: Object.fromEntries(
        ROLE_NAMES.map((r) => [
          r,
          {
            ...config.roles[r],
            has_custom_prompt: hasCustomPrompt(getConfigPath(), r),
            description: ROLE_DEFS[r].description,
          },
        ])
      ),
    };

    if (includeModels) {
      const avail = await listAvailableModels();
      payload.api_configured = avail.apiConfigured;
      payload.native_models = avail.native.map((m) => ({
        id: m.id,
        label: m.label,
        tier: m.tier,
      }));
      payload.external_models = avail.external.map((m) => ({
        id: m.id,
        label: m.label,
        api_model: m.apiModel,
      }));
      payload.recommended_builtin_models = pickRecommendedBuiltin(avail.builtin).map((m) => ({
        id: m.id,
        label: m.label,
        api_model: m.apiModel,
      }));
      payload.all_builtin_models = avail.builtin.map((m) => ({
        id: m.id,
        label: m.label,
        api_model: m.apiModel,
      }));
      if (avail.warning) payload.warning = avail.warning;
    }

    return toolOk(JSON.stringify(payload, null, 2));
  }

  if (name === "set_roles") {
    if (!params.roles || typeof params.roles !== "object") {
      return toolErr("Missing required object `roles`.");
    }
    const { config, settingsSynced } = await setRoleEntries(params.roles, {
      allowUnknown: Boolean(params.allow_unknown),
    });
    const { currentModel } = getCustomModelMap();
    const lines = [formatRolesMarkdown(config, currentModel)];
    if (Object.prototype.hasOwnProperty.call(params.roles, "main")) {
      lines.push(
        "",
        settingsSynced
          ? "Synced `main` to `settings.json` for new sessions. Run `/model` to switch the active live session immediately."
          : "`settings.json` already matches this `main` model."
      );
    }
    return toolOk(lines.join("\n"));
  }

  if (name === "run_role") {
    if (Array.isArray(params.tasks) && params.tasks.length > 0) {
      const startMs = Date.now();
      const items = await runRoleBatch(params.tasks, {
        mode: params.mode || "research",
        cwd: params.cwd,
        timeoutSeconds: params.timeout_seconds,
      });
      const wallSec = ((Date.now() - startMs) / 1000).toFixed(2);
      const passed = items.filter((i) => i.ok).length;
      const sections = [`[batch=${passed}/${items.length} ok | wall=${wallSec}s]`];
      for (const item of items) {
        if (item.ok) {
          sections.push(`## [${item.index + 1}] ${item.label}\n${formatSingleRoleResult(item.result)}`);
        } else {
          sections.push(`## [${item.index + 1}] ${item.label} [ERROR]\n${item.error}`);
        }
      }
      const resObj = toolOk(sections.join("\n\n"));
      if (passed === 0) resObj.isError = true;
      return resObj;
    }

    const res = await runRole({
      role: params.role,
      prompt: params.prompt,
      mode: params.mode || "research",
      cwd: params.cwd,
      conversationId: params.conversation_id || "",
      timeoutSeconds: params.timeout_seconds,
    });
    return toolOk(formatSingleRoleResult(res));
  }

  return toolErr(`Unknown tool: ${name}`);
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications have no id and must not receive a response.
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments);
      sendResult(id, result);
      return;
    }

    if (method === "resources/list") {
      sendResult(id, { resources: [] });
      return;
    }

    if (method === "prompts/list") {
      sendResult(id, { prompts: [] });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, toolErr(err?.message || String(err)));
    } else {
      sendError(id, -32603, err?.message || String(err));
    }
  }
}

let buffer = "";
let inFlight = 0;
let stdinEnded = false;

function maybeExit() {
  if (stdinEnded && inFlight === 0) {
    process.exit(0);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, "").trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
      continue;
    }
    inFlight += 1;
    handleRequest(parsed)
      .catch((err) => {
        process.stderr.write(`[agy-roles] unhandled error: ${err?.stack || err}\n`);
      })
      .finally(() => {
        inFlight -= 1;
        maybeExit();
      });
  }
});

process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
