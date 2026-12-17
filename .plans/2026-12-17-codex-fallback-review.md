# Thermo-nuclear review — Codex fallback (round 1)

Scope: only the Codex-fallback changes in tutor, remote-control and social-bot (other uncommitted work in those repos ignored). Reviewer wrote the code, so every assumption was re-derived against the live CLI.

Note: Codex auto-updated from 0.145.0 to 0.178.0 during the session (`/opt/homebrew/bin/codex -> Caskroom/codex/0.178.0`). All checks below were re-run on 0.178.0.

## Assumptions audit (3a)
| Assumption | Evidence | Holds? |
|---|---|---|
| exec/resume flags used still exist on 0.178 | `codex exec --help` / `exec resume --help` grep: `--sandbox --cd --add-dir` exec-only; `--disable --enable --image --json --skip-git-repo-check --dangerously-bypass-*` both | yes |
| `-c sandbox_mode="read-only"` enforces on resume | resumed thread asked to `touch probe.txt` → "Operation not permitted", file absent | yes |
| Bad/stale resume id fails (so Steward's resume fallback kicks in) | random UUID → exit 1, `no rollout found for thread id` | yes |
| Guard hook fires under `--dangerously-bypass-approvals-and-sandbox` | hook.sh wrote its stdin; model reported block | yes |
| `--dangerously-bypass-hook-trust` needed for the inline hook | without it the hook silently did not run, command executed | yes (needed) |
| Spawn failure (ENOENT) still emits `close` (tutor CodexProc relies on it) | node probe: `error ENOENT`, then `close -2` | yes |
| "Codex MCP servers are only stderr noise" (spec decision 3) | `~/.codex/config.toml:88-118` loads `node_repl`, `computer-use`, `binary_sandbox`; with `--disable shell_tool` the model still ran code via `node_repl` and returned a real directory count | **NO** |
| `--disable shell_tool` removes command execution | on 0.178 it no longer stops code running (via MCP `node_repl`) | **NO** |

## Blockers
1. **"Read-only" Codex runs can still act on the machine through the user's MCP servers.** `tutor/src/codex.ts` `codexArgs` and `remote-control/packages/host/src/agent-cli.ts` `buildCodexArgs` load the user's Codex config, so MCP servers (`computer-use`, `node_repl`) are available and run outside the sandbox. The Claude path blocks this (`--strict-mcp-config` in agent.ts, `--strict-mcp-config` + `--setting-sources ""` in tutor). Fix: pass `--ignore-user-config` (verified: MCP gone, login still works, shell off, `-c` hooks still fire). Same exposure in social-bot's existing `callCodexCli` (`ai-manager.ts`), which the fallback now routes Claude users into: add `--ignore-user-config` there too.
2. **Second copy of `ask()`.** `tutor/src/codex.ts` `CodexProc.ask` is a line-for-line copy of `ClaudeProc.ask` (`src/claude.ts:130-151`). Fix: one shared `askTurn(proc, …)` that both `ask` methods call.
3. **Nothing tests the agent.ts wiring.** Translator and arg tests pass even if `invokeClaudeCli` never used them. Fix: integration test in the style of `tests/chat-visibility.test.ts:148-171` (fake `codex` on `cfg.env.PATH`, configured claude binary missing) asserting the reply, session id and Codex argv.
4. **A failed image write leaves a tutor chat stuck "busy" forever.** `CodexProc.send` sets `busy = true` before `mkdtempSync`/`writeFileSync`; if either throws, every later turn throws "busy". Fix: set `busy` after the images are written.

## Performance
- Codex has no warm process: every tutor turn is a cold `codex exec` (social-bot live testConnection: 6.5 s round-trip on Codex). Tutor's pre-warmed "spare" process gives no benefit on Codex. Accepted (Codex has no stream-input mode); noted.

## Risks / questions
- Codex auto-updates; flag semantics already drifted once this session (`shell_tool`). The guard hook silently stops running if hook-trust semantics change. No automated guard against that beyond the live check.
- With `--ignore-user-config`, Codex uses its built-in default model, not the model in `~/.codex/config.toml` (verified hook payload `model: gpt-6.2-sol`).
- social-bot shows the saved provider name ("Claude Code CLI") while Codex actually answers; only Test Connection says so.

## Suggested improvements
- social-bot `callAI`: the fallback branch and the switch could be one dispatch with `model = switched ? '' : cfg.model`.
- remote-control timeout/error strings still say "Claude CLI" when Codex ran.

## Docs freshness
- `tutor/README.md:10,14` say tutor needs the `claude` CLI; add the Codex fallback and `TUTOR_AGENT` to the config table (`README.md:48`).

## TLDR
Blockers
1. **"Read-only" Codex runs could still control the Mac.** The user's Codex config loads MCP tools (computer use, a Node runner) that run outside the sandbox; tutor and Steward's paused mode would not really be read-only, and social-bot prompts built from web content could drive them. Fix: `--ignore-user-config`.
2. **The "ask a question and wait" logic exists twice in tutor.** `CodexProc.ask` copies `ClaudeProc.ask`; a fix to one would miss the other.
3. **Steward's Codex path has no end-to-end test.** Unit tests would still pass if `invokeClaudeCli` stopped using Codex.
4. **One bad image attachment can freeze a tutor chat.** `busy` is set before images are written; a write error leaves it stuck.

Performance
- **Each tutor answer on Codex pays a cold start (~6 s seen).** No warm process exists on Codex.

Risks / questions
- **A Codex auto-update could quietly turn off Steward's guard.** It only runs because of the hook-trust flag.
- **Codex uses its own default model**, not the one set in the user's Codex config.
- **social-bot names Claude in the UI while Codex answers.**

Suggested improvements
- **social-bot dispatch can be one switch.**
- **Steward error messages say "Claude CLI" on Codex.**

Docs freshness
- **tutor README still says Claude is required.**

Verdict: **Block** (round 1) — fixes below.

## Fix log (no commits: user rule — every fix is uncommitted in the working tree)
1. Fixed — `--ignore-user-config` added to tutor `codexArgs`, remote-control `buildCodexArgs`, social-bot `callCodexCli`. Verified live: no MCP tools, login works, shell off, `-c` hook still fires. Tests updated to assert the flag.
2. Fixed — new `tutor/src/turn.ts` `askTurn()`; `ClaudeProc.ask` and `CodexProc.ask` both delegate to it.
3. Fixed — `remote-control/tests/agent-cli.test.ts` "invokeClaudeCli on Codex": real `createStewardHost`, missing Claude binary, fake `codex` on `cfg.env.PATH`; asserts reply, session id, Bash trace, stdin prompt and Codex argv. Fails if the agent.ts wiring is reverted.
4. Fixed — `busy` now set after images are written. No test (needs a failing temp-dir write); judged not worth a filesystem mock.

Re-verification: tutor `npm test` 38/38; tutor live on real Codex (code question with tool use, two-turn memory) OK; remote-control `vitest run` 297 pass / 3 fail (same 3 pre-existing failures as baseline), host typecheck clean; social-bot `vitest run` 67/67, typecheck clean.

## Round 2
Re-read the updated diff. No new blockers. Remaining items are the Performance, Risks and Suggested improvements above (left as follow-ups). Docs: tutor README updated (Codex fallback, `TUTOR_AGENT`).

Verdict (round 2): **Approve with changes** — follow-ups only.
