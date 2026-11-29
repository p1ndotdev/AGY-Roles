---
name: roles
description: >-
  Zero-token popup Terminal UI setup and hybrid native/API management for model roles
  (main, smart, fast, plan, commit, advisor). Use when the user invokes `/roles` or
  `/roles ask` or asks to configure, view, or change model roles.
---

# Model Roles Setup (`/roles`)

By default, `/roles`, `/agy-roles:roles`, `/roles show`, `/roles models`, `/roles set`, `/roles delegation`, `/roles advisor`, `/roles prompt`, `/roles inherit`, and `/roles reset` are intercepted at **0 tokens** by the `PreInvocation` hook (bare `/roles` opens the popup Terminal UI).

When this skill executes directly (for example via `/roles ask` on headless/SSH or a natural-language setup request):

## Steps

1. Call `list_roles` (with `include_models: true`) to load current role mappings and available models (`native_models`, `external_models`, `recommended_builtin_models`).
2. Build **one** `ask_question` call containing questions for `main`, `smart`, `fast`, `plan`, `commit`, and `advisor`:
   - For `main`: include `external_models` + `recommended_builtin_models` (do not include `native:*`).
   - For `smart`, `fast`, `plan`, `commit`: include `native_models` (`native:pro`, `native:flash`, `native:flash_lite`) + `external_models` + `recommended_builtin_models` + `"Unset (fall back to main)"`.
   - For `advisor`: include `external_models` + `recommended_builtin_models` + `"Unset (fall back to smart)"` (do not include `native:*`).
   - Put the currently configured choice (or best default) first prefixed with `(Recommended)`.
3. Strip any `(Recommended) ` prefix, map `"Unset ..."` to `""`, and call `set_roles`.
4. Print the resulting role table. If `main` changed, remind the user that `settings.json` was updated for new sessions and `/model` switches the current live session immediately.
