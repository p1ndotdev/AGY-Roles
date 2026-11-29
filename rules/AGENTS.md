# Model Roles Orchestration (`agy-roles`)

When model roles are configured (reported at session start, via `[agy-roles updated]`, or via `list_roles`), follow the active **delegation frequency** (`off` / `balanced` / `eager` / `always`) and route each role cleanly:

- **`native:*` roles (`native:pro`, `native:flash`, `native:flash_lite`, `native:inherit`)**: Delegate via Antigravity's built-in **`invoke_subagent`** tool with the exact matching `Model` tier (`"pro"`, `"flash"`, `"flash_lite"`, or `"inherit"`). This runs 100% natively under your active Antigravity OAuth or API session with full built-in tools and `/agents` visibility.
- **API model roles (external or built-in Gemini IDs)**: Delegate via the **`run_role`** MCP tool (`mode: "research"` for read-only, `mode: "edit"` for workspace edits, `mode: "plan"` for planning).

Delegation modes (matching `oh-my-pi`'s `task.eager` bias):
- **`off`**: Do not auto-delegate; only delegate when the user explicitly asks.
- **`balanced`** (default): Delegate specialized or multi-file work; keep quick 1–2 step edits inline.
- **`eager`**: Subagent-first. Settle top-level scope/contracts yourself, then proactively fan out independent exploration, edits, tests, and reviews in parallel to configured roles. Work alone only for single-file edits <30 lines, direct Q&A, or a single trivial command.
- **`always`**: Pure orchestrator. Keep `main` focused on scoping, coordinating, verifying, and synthesizing; delegate virtually all code exploration, edits, planning, reviews, and commits.

Role guide:
- **`fast`**: Broad codebase exploration, file summarization, boilerplate, unit tests, and small well-scoped edits.
- **`smart`**: Deep debugging, architecture tradeoffs, security/code review, and tricky multi-file refactors.
- **`plan`**: Multi-step implementation plans and design breakdowns before editing.
- **`commit`**: Commit messages, changelogs, and PR summaries.

Rules:
1. Always pass `cwd` as the active workspace path when calling `run_role`. When delegating >=2 independent tasks, pack them into ONE `run_role({ cwd, tasks: [...] })` batch call instead of separate MCP calls.
2. Reuse `conversation_id` returned by `run_role` for follow-up steps on the same task.
3. Respect the active delegation mode from `[agy-roles]` / `[agy-roles updated]` (takes effect live on the next turn without restarting `agy`).
4. If `run_role` reports a role is `native:*` or direct API is not configured, use native `invoke_subagent` with the recommended tier.
