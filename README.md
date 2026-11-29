# agy-roles

Hybrid Native + API model role routing plugin for Antigravity (`agy`), inspired by `oh-my-pi`'s `modelRoles`, `task.eager`, and `advisor`.

Zero runtime dependencies (Node.js 20+).

## Features

- **6 configurable roles** (`main`, `smart`, `fast`, `plan`, `commit`, `advisor`):
  - **Native Antigravity tiers** (`native:pro`, `native:flash`, `native:flash_lite`, `native:inherit`) → delegates via `agy`'s built-in `invoke_subagent` (works on both Google OAuth and API key setups).
  - **API models** (built-in Gemini or external Gemini-compatible endpoints via `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL`) → delegates single or batched parallel tasks (`run_role({ cwd, tasks: [...] })`) with thinking budgets, fallback chains, in-memory rules/skills cache, parallel read-only tools, and old tool-result compaction.
- **0-token Popup Terminal UI** (`/roles`) to pick models, thinking levels, prompt modes (`default` / `agy` / `custom`), delegation frequency, advisor mode, and rule/skill inheritance.
- **Live mid-session reload** via `PreInvocation` hook — role, thinking, prompt, delegation, and advisor changes take effect on the very next turn without restarting `agy` (only switching `main` mid-session uses `/model`).
- **Rule & Skill inheritance** — workers inherit enabled global/plugin/workspace rules and can load any discovered skill on demand via the sandboxed `read_skill` tool.
- **Independent Advisor** (`PostInvocation` hook) — reviews completed turns read-only using redacted tool output excerpts, workspace rules (`AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md`), and optional advisor-only `WATCHDOG.md` files (user + repo ancestor → `cwd`). Prints `advisor (<verdict> · <model>): ...`, triggers `force_continue` on `concern`/`blocker` findings, skips pending background tasks, suppresses content-free filler (`Stop.`, `LGTM`), supports severity-aware escalation dedupe (`nit → concern → blocker`), and enforces `immuneTurns` cooldown (`blocker` exempt).
- **Bundled Status Line** ([scripts/statusline.js](scripts/statusline.js)) — displays live `[ADVISOR:OFF|EDITS|ALWAYS·OK|REVIEWING]`, auto-detected `[PONYTAIL:*]` and `[CAVEMAN]`/`[ULTRACAVE]`/`[MEGACAVE]` badges, and a right-aligned color-coded context window progress bar (`████░░░░░░ 42% (420k/1M)`), with async stdin timeout protection on Windows. Enable in one command with `/roles statusline on`.

## Install

```bash
agy plugin install https://github.com/p1ndotdev/AGY-Roles
```

Or from a local checkout:

```bash
agy plugin validate --strict .
agy plugin install .
```

> **Windows note:** If `agy plugin install` hits an `Access is denied` rename error, copy the plugin directory directly to `~/.gemini/config/plugins/agy-roles` and run `agy plugin validate --strict ~/.gemini/config/plugins/agy-roles`.

## Update

Your saved role mappings, custom prompts, and logs in `~/.gemini/antigravity-cli/plugin_data/agy-roles/` are preserved when updating.

From GitHub (macOS / Linux):

```bash
agy plugin uninstall agy-roles
agy plugin install https://github.com/p1ndotdev/AGY-Roles
```

From a local checkout:

```bash
git pull
agy plugin uninstall agy-roles
agy plugin install .
```

On Windows (if `agy plugin install` hits `Access is denied`, sync directly into the installed plugin folder):

```powershell
git pull
Copy-Item -Recurse -Force .\scripts, .\skills, .\rules, .\assets, .\plugin.json, .\hooks.json, .\mcp_config.json "$env:USERPROFILE\.gemini\config\plugins\agy-roles\"
agy plugin validate --strict "$env:USERPROFILE\.gemini\config\plugins\agy-roles"
```

> Restart `agy` after updating so hooks and the MCP server reload the new files.

## Usage (0 tokens)

| Command | Action |
| :--- | :--- |
| `/roles` (or `/agy-roles:roles`) | Open popup Terminal UI (`↑/↓` move, `←/→` cycle, `Tab` Model/Think/Prompt, `Space` full picker, `D` delegation, `A` advisor, `P` edit prompt, `G` global prompt, `R` reset prompt, `I` inherit, `X` clear, `S`/`Enter` save, `Esc` cancel) |
| `/roles show` | Show current role table, delegation, advisor, inherit flags & prompt modes |
| `/roles models` | List Native OAuth tiers, external API models, and built-in Gemini models |
| `/roles set <role> <model>[:effort][,<fallback>...]` | Assign a role directly |
| `/roles delegation <off\|balanced\|eager\|always>` | Set how proactively `main` delegates work (alias: `/roles mode`) |
| `/roles advisor <off\|edits\|always>` | Toggle PostInvocation reviewer (`min <nit\|concern\|blocker>`, `immune <0-10>`, `log` for recent runs) |
| `/roles statusline <on\|off>` | Enable/disable bundled status line (Ponytail, Caveman, Advisor & context bar) |
| `/roles prompt [show\|mode\|edit\|reset] ...` | Switch `default`/`agy`/`custom` prompt mode or edit `$PLUGIN_DATA/prompts/<role\|global>.md` |
| `/roles inherit <rules\|skills> <on\|off>` | Toggle inheriting global/plugin/workspace rules or skills |
| `/roles reset [role\|all]` | Clear one or all roles |
| `/roles ask` | Inline `ask_question` wizard fallback (for SSH/headless terminals) |

### Examples

```text
/roles set smart native:pro
/roles set fast native:flash
/roles set plan gemini-4-neon:xhigh
/roles set commit native:flash_lite
/roles delegation eager
/roles advisor edits
/roles advisor immune 3
```

### Advisor-only `WATCHDOG.md`

Add review checklists visible **only** to `advisor` (never injected into `main`) in any of:
- User level: `~/.gemini/antigravity-cli/plugin_data/agy-roles/WATCHDOG.md` or `~/.gemini/config/WATCHDOG.md`
- Project level (walked ancestor → `cwd` up to git root): `WATCHDOG.md`, `.agy/WATCHDOG.md`, or `.omp/WATCHDOG.md`

## Development

```bash
node --test test/roles.test.mjs
agy plugin validate --strict .
```

## License

MIT
