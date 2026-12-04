# Secfoo Automations & Hook Framework

Pre-built security automations for AI coding tools (`#240`–`#251`). Every recipe is **off by default**, runs **local by default** (no cloud key required), and reports every outcome (`success`, `skipped`, `failed`, `timeout`, `not_submitted`) cleanly via `#241` + `#242`.

## Quick Start

```bash
secfoo automations list
secfoo automations enable commit-guard --tool claude-code --scope project --dry-run
secfoo automations enable commit-guard --tool claude-code --scope project
secfoo automations status
secfoo automations doctor
```

## Built-in Recipes (`src/secfoo/automations/recipes/*.toml`)

| Recipe | Trigger Event | Skills | Blocking | Default Mode |
|---|---|---|---|---|
| `commit-guard` | `pre_shell` (`git commit/push`, `gh pr create`) | `secret-scanning`, `sast` | Yes (`high`) | `delegate` |
| `turn-review` | `turn_end` | `sast` | Yes (`high`, loop-guarded) | `delegate` |
| `dependency-watch` | `post_edit`, `file_save` | `sca-reachability` | No (background) | `delegate` |
| `design-review` | `post_edit`, `file_save` | `threat-modeling`, `security-architecture-review` | No (background) | `delegate` |
| `ai-feature-review` | `post_edit`, `file_save` | `responsible-ai-compliance`, `prompt-review` | No (background) | `delegate` |
| `session-brief` | `session_start` | — (local DB read `<1s`) | No | `host` |
| `session-flush` | `session_end` | — (`not_submitted` + outbox flush) | No | `host` |
| `fix-findings` | `manual` | On-demand skill/command | No | `host` |
| `scheduled-baseline` | `schedule` | `sast`, `secret-scanning`, `sca-reachability` | No | `delegate` |

## Which Recipes Work Where (11-Tool Matrix)

✓ = supported and verified via fixtures/adapter, ◐ = partial / requires manual UI or cloud allowlist setup, ✗ = not available natively on host.

| Tool (`--tool`) | Block Shell (`commit-guard`) | Turn End (`turn-review`) | Post-Edit / File Save (`dependency-watch`, `design-review`, `ai-feature-review`) | Background Hooks | Cloud / Scheduled | Plugin Bundle | Per-Tool Guide & Config |
|---|---|---|---|---|---|---|---|
| Claude Code (`claude-code`) | ✓ `PreToolUse` deny | ✓ `Stop` block (8-cap + loop guard) | ✓ `PostToolUse` | ✓ `async`, `asyncRewake`, detached `--resume` | ✓ cloud scheduled tasks | ✓ `plugins/secfoo/.claude-plugin/plugin.json` | [Claude Code Section](#claude-code-reference-implementation--243) (`.claude/settings.json`) |
| Grok Build / Cursor (`grok-build`) | ✓ `beforeShellExecution` deny | ✓ `stop` -> `followup_message` (`loop_limit` 5) | ✓ `afterFileEdit` | ◐ detached `--resume` | ✓ Automations (`schedule` + events) | ◐ Customize / `.cursor/rules/` | [Grok Build Guide](automations-grok-build.md) (`.cursor/hooks.json`) |
| GitHub Copilot (`copilot`) | ✓ `preToolUse` deny | ✓ `agentStop` block (8-cap) | ✓ `postToolUse` | ◐ detached `--resume` | ◐ Copilot Coding Agent + GH Actions | ✓ Agent Plugins 1.0 | [Copilot Guide](automations-copilot.md) (`.github/hooks/secfoo.json`) |
| OpenAI Codex (`codex`) | ✓ `PreToolUse` deny | ✓ `Stop` block | ✓ `PostToolUse` | ✓ `async`, detached `--resume` | ◐ scheduled tasks (app/web) | ✓ `.agents/skills` | [Codex Guide](automations-codex.md) (`.codex/hooks.json`) |
| Gemini CLI (`gemini-cli`) | ✓ `BeforeTool` deny | ◐ `AfterAgent` retry (diff-hash loop guard) | ✓ `AfterTool` | ◐ detached `--resume` | ✗ | ✓ Gemini extension (`plugins/gemini-secfoo/`) | [Gemini & Antigravity Guide](automations-gemini-antigravity.md) (`.gemini/settings.json`) |
| Antigravity (`antigravity`) | ✓ `PreToolUse` deny | ◐ `Stop` -> system feedback (cannot force retry) | ✓ `PostToolUse` | ◐ detached `--resume` | ◐ `/schedule` cron tool | ✓ plugins dir | [Gemini & Antigravity Guide](automations-gemini-antigravity.md) (`.agents/hooks.json`) |
| Devin (`devin`) | ✓ `PreToolUse` exit `2` | ✓ `Stop` block | ✓ `PostToolUse` | ◐ detached `--resume` | ✓ Devin Automations + cron + webhook | ◐ reads `.claude/settings.json` too | [Devin Guide](automations-devin.md) (`.devin/hooks.v1.json`) |
| Factory Droid (`droid`) | ✓ `PreToolUse` deny (`Bash`) | ✓ `Stop` block | ✓ `PostToolUse` (`Create\|Edit\|ApplyPatch`) | ◐ detached `--resume` | ✗ | ✗ | [Factory Droid Guide](automations-droid.md) (`.factory/hooks.json`) |
| OpenCode (`opencode`) | ✓ `tool.execute.before` throw | ✓ `ctx.session.prompt` on `session.idle` | ✓ `tool.execute.after` (`ctx.session.synthetic`) | ✓ JS/TS shim (`spawnSync` `pre_shell` + async `spawn`) | ✗ | ✓ `@secfoo/opencode-plugin` (`plugins/opencode-secfoo/`) | [OpenCode Guide](automations-opencode.md) (`.opencode/plugins/secfoo.ts`) |
| Kiro (`kiro`) | ✓ `Pre Tool Use` exit `2` | ◐ `Agent Stop` -> agent context | ✓ `File Save` (15 s path-set debounce) | ◐ detached `--resume` | ✗ | ✗ | [Kiro & Cline Guide](automations-kiro-cline.md) (`.kiro/hooks/secfoo-*.json`) |
| Cline (`cline`) | ✓ `PreToolUse` (`cancel: true`) | ◐ `TaskComplete` -> `contextModification` | ✓ `PostToolUse` (`toolName` + `tool`) | ◐ detached `--resume` | ✗ | ✗ | [Kiro & Cline Guide](automations-kiro-cline.md) (`.clinerules/hooks/`, enable in Hooks tab) |

## Delegate Mode vs Host Mode

- **`delegate` (default)**: `secfoo hook` invokes `secfoo`'s own configured agent CLI or API runner on the scoped diff/files, enforces budget timeouts, writes findings locally + to the portal outbox, and returns the verdict immediately to the host tool (or detaches via `secfoo hook --resume <job_id>` on background/timeout runs).
- **`host` (`--mode host`)**: Used by default for fast local recipes (`session-brief`, `session-flush`) or when the host tool has the `secfoo` MCP server configured (`secfoo mcp serve`). `secfoo hook` creates a `pending` run record and injects a skill instruction referencing `submit_report(..., run_id="...")`; if the session ends without `submit_report`, `session-flush` marks stale `pending` runs as `not_submitted`.

## Safety, Cross-Tool Hazards & Portal Reporting

1. **Recursion guard:** Nested CLI reviews launched by `secfoo` carry `SECFOO_AUTOMATION_DEPTH=1` (plus `--settings` hook-disable on Claude Code, `--pure` on OpenCode, and depth check before spawning in `secfoo.ts` / `droid`). `secfoo hook` exits `0` immediately when `SECFOO_AUTOMATION_DEPTH` is set.
2. **Cross-config host detection & deduplication:** Shared `.claude/settings.json` readers (Copilot, Devin, Grok Build, Antigravity) are disambiguated by environment + payload shape (`detect_host`) and deduplicated within `DEDUPE_WINDOW_SECONDS` (`10 s`) and `FILE_SAVE_DEBOUNCE_SECONDS` (`15 s`).
3. **Untrusted hook payloads & privacy:** Paths from stdin JSON are resolved inside `workspace_roots`, filtered through built-in excludes, and never passed to a shell. `user_email`, `transcript_path`, prompts, and tool arguments are stripped by `cloud.sanitize_trigger` and never sent to the portal.
4. **Fail open & guaranteed delivery:** Internal errors, missing keys, or budget timeouts allow the developer action and queue the run outcome (`success`, `skipped`, `failed`, `timeout`, `not_submitted`) locally for later flush (`secfoo cloud sync` / `session-flush`). See [docs/CI.md](CI.md) for scheduled/cloud baseline workflows.

## Tool Guides & Verification Matrix

### Claude Code (Reference Implementation — `#243`)

- **Settings scopes:** `~/.claude/settings.json` (`user`), `.claude/settings.json` (`project`), `.claude/settings.local.json` (`local`), plus plugin `plugins/secfoo/hooks/hooks.json` (generated disabled by default via `scripts/build_plugins.py --hooks`).
- **On-the-fly control:** `secfoo automations enable commit-guard --tool claude-code --scope project` or `/secfoo:automations` inside Claude Code; fix findings end-to-end with `/secfoo:fix-findings`.
- **Cloud `/schedule` baseline task example:**
  ```yaml
  # Trigger: Daily schedule in Claude Code Web/Cloud (`/schedule`)
  # Secrets: set SECFOO_API_KEY (sfc_ingest_...) in the scheduled task environment
  prompt: |
    Install or run secfoo on the default branch and push full baseline telemetry:
    pip install secfoo || uvx secfoo
    secfoo run --skill sast --skill secret-scanning --skill sca-reachability --target . --agent claude --json
  ```
- **Admins & diagnostics:** Run `secfoo automations doctor --tool claude-code` to detect `disableAllHooks` or `allowManagedHooksOnly` blocks.

| Tool | Version Checked | OS | Recipes & Commands Tested | Portal `trigger.host` |
|---|---|---|---|---|
| `claude-code` | `2.1.273 (Claude Code)` | Windows 11 | `claude plugin validate .` & `./plugins/secfoo`; `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, `SessionEnd` fixture round trips; `enable`/`disable` across 3 scopes; `SECFOO_AUTOMATION_DEPTH=1` + `--settings disableAllHooks` guard | `claude-code` |
