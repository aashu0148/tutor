# Codex fallback — implementation plan

**Spec / source:** /Users/aashu/coding/my-attempts/tutor/.specs/2026-12-17-codex-fallback.md
**Research:** /Users/aashu/coding/my-attempts/tutor/.research/2026-12-17-codex-exec.md
**Branch:** current branch in each repo (tutor `master`, remote-control `main`, social-bot `main`). No commits (user rule).
**Mode:** autonomous. Social-bot and remote-control have the user's uncommitted work — edit on top, never revert or stash.

## Progress
- [x] Task 1: tutor — `src/codex.ts` (pickAgent, codexArgs, CodexProc)
- [x] Task 2: tutor — wire `startProc` into claude.ts / session.ts, Bash tool label
- [x] Task 3: tutor — tests + live Codex check
- [x] Task 4: remote-control — `packages/host/src/agent-cli.ts` (pick, args, translator)
- [x] Task 5: remote-control — wire into `invokeClaudeCli`
- [x] Task 6: remote-control — tests + typecheck + live Codex check (incl. guard hook env)
- [x] Task 7: social-bot — CLI fallback in `callAI` + test
- [x] Task 8: final verification across all three

## Dependencies
Tasks 1→2→3 (tutor), 4→5→6 (remote-control), 7 alone. The three tracks are independent. Task 8 needs all.

---

## Task 1: tutor — create src/codex.ts
**Depends on:** none
**Files:** Create `/Users/aashu/coding/my-attempts/tutor/src/codex.ts`. Precedent: `src/claude.ts` (ClaudeProc).

**Steps:**
1. `findOnPath(name, env = process.env): string | null` — split `env.PATH` by `path.delimiter`, return first `join(dir, name)` passing `accessSync(X_OK)`.
2. `pickAgent(env = process.env, find = findOnPath): "claude" | "codex"` — `TUTOR_AGENT` (`claude`|`codex`, case-insensitive) wins; else claude if found; else codex if found; else `"claude"`.
3. `codexArgs(o: ProcOptions, threadId?: string, imagePaths: string[] = []): string[]` —
   `["exec", ...(threadId ? ["resume"] : []), ...imagePaths.flatMap(p => ["-i", p]), "--json", "--skip-git-repo-check", "-c", "developer_instructions=" + JSON.stringify(o.systemPrompt), ...(o.codeTools ? [] : ["--disable", "shell_tool"]), ...(threadId ? ["-c", 'sandbox_mode="read-only"', threadId] : ["-s", "read-only", "-C", o.cwd]), "-"]`.
   Images go right after `exec`/`resume` because `-i` is variadic and must be ended by a flag. Claude model is never passed.
4. `codexErrorText(msg)` — if `msg` parses as JSON with `error.message`, return that, else `msg`.
5. `class CodexProc extends EventEmitter` with the ClaudeProc surface: `opts`, `busy`, `alive`, `send(text, images)`, `ask(text, timeoutMs, images)`, `kill()`; events `text`, `tool`, `result`, `exit`.
   - `send`: throws like ClaudeProc when dead/busy; resets per-turn state; writes images to `mkdtempSync(join(tmpdir(), "tutor-codex-"))` as `img-N.<png|jpg|gif|webp>`; spawns `codex` with `codexArgs(opts, threadId, paths)`, `cwd: opts.cwd`; `stdin.end(text)`.
   - JSONL: `thread.started` → keep `thread_id`; `item.started` command_execution → emit `tool {name:"Bash", input:{command}}`; `item.completed` agent_message → remember as last text; `turn.completed` → busy=false, emit `text` (last text, if any) then `result {text, isError:false}`; `turn.failed`/`error` → remember `codexErrorText` message.
   - On `close`: delete image dir; if still busy → busy=false, emit `result {isError:true, text: failure || stderr tail || "codex exited (code)"}`; if `!alive` emit `exit`.
   - `kill`: alive=false; SIGTERM running child, else emit `exit` directly.
   - `ask` identical to ClaudeProc's.

**Verify:** `cd /Users/aashu/coding/my-attempts/tutor && node -e 'import("./src/codex.ts").then(m=>console.log(Object.keys(m)))'` — Expected: lists `CodexProc`, `codexArgs`, `findOnPath`, `pickAgent`.
**Out of scope:** changing ClaudeProc's Claude args.

## Task 2: tutor — wire it in
**Depends on:** 1
**Files:** Modify `src/claude.ts` (add `AgentProc`, `startProc`, runOnce uses it), `src/session.ts` (`ClaudeProc` type/constructor → `AgentProc`/`startProc`; `toolLabel` adds `Bash` → `running <command…60 chars>`).
**Verify:** `npm test` in tutor — Expected: all pass.

## Task 3: tutor — tests + live check
**Depends on:** 2
**Files:** Create `test/codex.test.ts` (style of existing `test/*.test.ts`, node:test).
Tests: pickAgent (forced / claude / codex-only / none); codexArgs (first turn, resume, no-code-tools, images before `--json`); CodexProc against a fake `codex` script on a temp PATH that logs its argv and prints recorded JSONL — two turns (2nd argv contains `resume <thread id>`), tool event, failure → `isError` with inner message.
Live: `TUTOR_AGENT=codex node -e` running `runOnce` in the tutor dir asking a one-line question with `codeTools:true` — Expected: an answer string.
**Verify:** `npm test` — Expected: pass count includes the new file, 0 fail.

## Task 4: remote-control — create packages/host/src/agent-cli.ts
**Depends on:** none
**Steps:**
1. `findOnPath`, `pickAgentCli(claudeBinary, env, find)` → `{kind, binary}`; `STEWARD_AGENT` override; claude binary with a `/` is checked directly, else via PATH; else `codex`; else claude with the configured binary.
2. `buildCodexArgs({systemPrompt, isActing, skipPermissions, resumeSessionId?, cwd, addDirs, guardCommand?})` — `exec [resume]`, `--json --skip-git-repo-check -c developer_instructions=…`; guard: `--enable hooks --dangerously-bypass-hook-trust -c hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command=<json>}]}]`; acting+skip → `--dangerously-bypass-approvals-and-sandbox`; else sandbox `workspace-write` (acting) / `read-only` (paused) via `-s` (first turn) or `-c sandbox_mode="…"` (resume); first turn adds `-C cwd`, and `--add-dir` per dir only for workspace-write; resume id; `-`.
3. `CodexStreamTranslator` — `push(chunk): string`, `flush(): string`, `getError(): string`; maps events to Claude stream-json lines exactly as the spec's translation table (tool ids = Codex item id; Bash command unwrapped from `/bin/bash -lc '…'`).
**Verify:** Task 6.

## Task 5: remote-control — wire into invokeClaudeCli (agent.ts ~3087–3607)
**Depends on:** 4
**Steps:** pick CLI at the top from `{...process.env, ...cfg.env}`; `useStreamJsonInput` only for claude; after `env` is built choose `spawnArgs` (Claude args unchanged, or `buildCodexArgs` with the hook command `node "<hookScript>"`, addDirs = the five existing `--add-dir` paths, `cwd: this.paths.repoRoot`); spawn `agentCli.binary`; route stdout (incl. drained trailing output and a final `flush()` on close/timeout) through the translator before `stdout`/collectors; rejection message prefers `translator.getError()`.
**Out of scope:** retry logic, resume fallback, trackers.

## Task 6: remote-control — tests + checks
**Files:** Create `tests/agent-cli.test.ts` (vitest; style of existing tests/).
Tests: pickAgentCli cases; buildCodexArgs for acting+skip / paused / resume; translator + `ClaudeStreamTracker` on recorded JSONL → result text, session id, Bash trace entry; failed turn → `is_error` result + `getError()` text.
**Verify:** `npx vitest run tests/agent-cli.test.ts` → pass; `npm -w @steward/host run typecheck` → no new errors (compare against a pre-change baseline); full `npm test` → no new failures vs baseline. Live: tsx script spawning real `codex` with `buildCodexArgs` (paused mode, guard command = a script that logs `STEWARD_READ_ONLY_MODE`) through translator + tracker → final text present and env var seen by the hook.

## Task 7: social-bot — automatic CLI fallback
**Files:** Modify `src/main/services/ai-manager.ts` (`pickCliProvider`, used in `callAI`; model only when provider unchanged; timing note mentions the switch); `tests/ai-manager.test.ts` (new case).
**Verify:** `npx vitest run tests/ai-manager.test.ts` → pass; `npm run typecheck` → no new errors vs baseline.

## Task 8: final verification
Run each repo's test command and typecheck; confirm Claude args unchanged when claude is installed (unit tests assert it for tutor `claudeArgs` untouched, remote-control claude path untouched by diff review).
