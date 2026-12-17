# Codex fallback for Claude CLI calls (tutor, remote-control, social-bot)

Status: approved (autonomous) · 2026-12-17

Reading of the request: three of the user's own tools shell out to the `claude` CLI. The user is
moving to the Codex CLI and wants each tool to keep working with whichever CLI is installed, with
no setup: Claude when it is there, Codex otherwise, and the existing behaviour (prompt, system
prompt, tools/permissions, streaming, resume, images) carried over as closely as Codex allows.

## TL;DR
- Each tool checks at run time which CLI is installed: `claude` first, then `codex`.
- When only Codex is there, calls go through `codex exec --json` and its events are translated so the rest of the code sees the same shape it already reads.
- Claude-only knobs (Claude model names, Claude flags) are dropped for Codex; Codex uses its own configured model.
- Nothing changes when Claude is installed; an env var can force either CLI.
- social-bot already has a Codex provider; it just gains the automatic switch.

## Problem
- tutor (`src/claude.ts`) always spawns `claude`; if it is missing every answer fails.
- remote-control (`packages/host/src/agent.ts` `invokeClaudeCli`) spawns `cfg.claude.binary` (default `claude`); same failure.
- social-bot (`src/main/services/ai-manager.ts`) runs whatever provider the user saved; a saved `claude-cli` with Claude uninstalled fails even when Codex is installed.

## Goals
- Automatic choice, no config change: claude → codex.
- Keep each tool's behaviour: system prompt, read-only vs acting permissions, tool-use progress, final text, session resume, images, timeouts, cancellation.
- Remote-control's safety guard (PreToolUse hook) keeps running under Codex.

## Non-goals
- Gemini/other CLIs in tutor and remote-control (social-bot already lists them as providers; its fallback chain covers its existing CLI providers only).
- Live steering (stream-json input) under Codex — Codex has no equivalent; steering is simply unavailable there.
- Token-by-token streaming under Codex (it emits whole messages).
- Choosing a Codex model per tool — Codex uses the user's own Codex config.

## Design

Research: `/Users/aashu/coding/my-attempts/tutor/.research/2026-12-17-codex-exec.md`.

### Shared idea (copied per repo, each repo is standalone)
1. **CLI detection** — `findOnPath(name)` scans `PATH` (plus the configured absolute path) for an executable. Checked on every spawn (a PATH scan is cheap), so installing or removing a CLI takes effect without a restart.
2. **Pick** — forced by env var if set (`TUTOR_AGENT`, `STEWARD_AGENT` = `claude` | `codex`), else claude if found, else codex if found, else claude (so the existing "not found" error still shows).
3. **Codex args** — `codex exec --json --skip-git-repo-check -c developer_instructions=<system prompt as JSON string> …` with permissions mapped (below), prompt on stdin (`-`). Later turns use `codex exec resume <thread_id> …`.
4. **Event translation** — Codex JSONL → Claude stream-json lines:
   - `thread.started` → `{type:"system",subtype:"init",session_id,model:"codex"}`
   - `item.started` command_execution / mcp_tool_call / web_search → `assistant` message with a `tool_use` block (`Bash {command}`, `mcp__server__tool {arguments}`, `WebSearch {query}`)
   - `item.completed` of those (and file_change, which has no start) → `user` message with `tool_result` (output, `is_error` when exit code ≠ 0 or status failed); file_change also emits its `tool_use` first (`Edit {file_path}`)
   - `item.completed` agent_message → `assistant` text block; reasoning → `thinking` block
   - `turn.completed` → `{type:"result",subtype:"success",result:<last agent message>,session_id,usage}`
   - `turn.failed` / `error` → `{type:"result",subtype:"error_during_execution",is_error:true,result:<message>}`

### tutor
- New `src/agent-cli.ts`: detection + `codexArgs()` + `CodexProc` with the same surface as `ClaudeProc` (`send`, `ask`, `kill`, `busy`, `alive`, events `text`/`tool`/`result`/`exit`). Each turn spawns one `codex exec` (first) or `codex exec resume <id>` (later). On `turn.completed` it emits the last agent message as one `text` event, then `result`.
- `startProc(opts)` returns `ClaudeProc` or `CodexProc`; `session.ts`, `runOnce` use it.
- Mapping: `codeTools` → `-s read-only` (sandboxed shell can read code); no code tools → `-s read-only --disable shell_tool`; `cwd` → spawn cwd and `-C`; images → temp files passed with `-i`, deleted after the turn; Claude model (`TUTOR_MODEL`/default) not forwarded.
- `toolLabel` gains `Bash` → "running …".

### remote-control
- New `packages/host/src/agent-cli.ts`: detection, `buildCodexArgs()`, `CodexStreamTranslator`.
- `invokeClaudeCli`: picks the CLI; for Codex, builds Codex args, never uses stream-json input (no steering), pipes stdout through the translator before `traceCollector`/`streamTracker`, and on failure prefers the Codex error message over noisy stderr.
- Mapping: acting + skipPermissions → `--dangerously-bypass-approvals-and-sandbox`; acting without skip → `-s workspace-write`; paused/read-only → `-s read-only` (resume: `-c sandbox_mode=…`). System prompt → `developer_instructions`. `--add-dir` dirs passed only with the `workspace-write` sandbox (the only mode where they mean anything). Paused mode uses Codex's OS read-only sandbox, which is stricter than Claude's guard-only read-only mode: observation scripts that write files may fail there under Codex (accepted; safe direction). Tool guard → Codex PreToolUse hook (`--enable hooks --dangerously-bypass-hook-trust -c hooks.PreToolUse=[…]`) with the same env vars. `cfg.extraArgs`, `provider`, `baseUrl`, `model` are Claude-only → not passed. `cfg.env` and steward env vars pass through. Resume ids: Codex thread id is returned as `sessionId`; a stale Claude id fails resume and the existing fallback handles it.

### social-bot
- `callAI`: for CLI providers (`claude-cli`, `codex-cli`, `gemini-cli`), if the saved one's binary is missing, use the first installed of claude → codex → gemini. The saved model is passed only when the provider actually used is the saved one. `lastTimingNote` notes the switch.

## Design Decisions
| Decision | Choice | Why |
|---|---|---|
| Detection | PATH scan, no spawn | fast, no side effects; matches social-bot's `findExecutable` |
| Preference | claude first | user: "if claude is not available … switch to codex" |
| Override | env var per tool | lets the user force Codex and lets us test it with Claude installed |
| Integration | translate Codex events into Claude stream-json | existing parsers/trackers untouched; smallest diff in a 5k-line file |
| Model | not forwarded to Codex | Claude names fail on Codex (verified `model_not_found`) |
| System prompt | `-c developer_instructions` | verified to work; also on resume |
| Session | Codex sessions persisted | needed for `resume`; tutor's Claude path keeps `--no-session-persistence` |
| Guard hook | Codex PreToolUse hook | verified Claude-compatible payload and exit-2 blocking |

## Acceptance criteria
- tutor: with `TUTOR_AGENT=codex`, a `runOnce` call returns the model's answer; a `CodexProc` answers two turns where the second relies on the first (resume works); `startProc` returns `ClaudeProc` when claude is on PATH and no override.
- tutor: translator/arg unit tests pass with `npm test`.
- remote-control: unit tests feed recorded Codex JSONL through the translator into `ClaudeStreamTracker` and get the final text, session id and a Bash tool trace entry; a failed turn yields an error result; typecheck and existing tests pass.
- social-bot: unit test — saved `claude-cli`, finder says claude missing and codex present → Codex is spawned; typecheck and tests pass.
- With claude installed and no override, all three build the exact same Claude args as before.

## Open Questions (resolved)
- [x] Which other CLIs count as "every other option"? — **Autonomous:** read as "every existing option/flag maps over"; CLI chain is claude → codex (social-bot also keeps its existing gemini CLI provider in the chain) — rung 1 (user named claude and codex) + 5.
- [x] How to force a CLI? — **Autonomous:** env var, not a config field — rung 5 (no config change wanted, reversible).
- [x] Model under Codex? — **Autonomous:** Codex's own default — rung 4 (verified Claude names fail).
- [x] Steering in remote-control under Codex? — **Autonomous:** unavailable — rung 4 (no Codex stream input).
- [x] Text streaming in tutor under Codex? — **Autonomous:** emit final answer once at turn end — rung 4 (Codex sends whole messages, commentary messages would garble the chat).
- [x] Remote-control acting mode safety? — **Autonomous:** map tool guard to Codex hook; acting+skip uses full bypass, same as Claude's skip-permissions — rung 2 + 4.
- [x] Codex MCP isolation? — **Autonomous:** `--ignore-user-config` — rung 4 (verified it drops MCP servers and keeps login; first answer "not done" was wrong, see review).

## Autonomous Decisions
High-stakes first:
1. remote-control acting mode under Codex runs with `--dangerously-bypass-approvals-and-sandbox` (mirrors Claude `--dangerously-skip-permissions`), guarded by the same PreToolUse hook. Review this.
2. Remote-control drops `cfg.extraArgs`/`provider`/`baseUrl`/`model` for Codex (Claude-only).
3. Codex runs use `--ignore-user-config` (reversed after review: the user's Codex config loads MCP servers such as computer use that run outside the sandbox). This also applies to social-bot's existing Codex provider, so a saved Codex setup there no longer reads `~/.codex/config.toml` either. Review this.
4. Env-var overrides `TUTOR_AGENT`, `STEWARD_AGENT`.
5. Codex model = Codex's built-in default (user config is ignored, see 3); social-bot still passes a model saved for the Codex provider.
6. No steering / no token streaming under Codex.
7. social-bot fallback chain claude → codex → gemini among CLI providers only.

## Changelog
- 2026-12-17: written and self-approved (autonomous mode).
- 2026-12-17: after review — Codex runs ignore the user's Codex config (MCP isolation); Codex 0.178 noted.
