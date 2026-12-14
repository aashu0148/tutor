# Thermo-nuclear review: tutor (whole project)

Target: everything in `/Users/aashu/coding/my-attempts/tutor` (fresh git repo, nothing committed, so every file is "the diff"): `src/*.ts` (1931 lines), `web/*` (813), `test/*.ts` (201), `bin/tutor`, `package.json`, `README.md`. Checked against `.specs/2026-12-14-tutor.md`, `.plans/2026-12-14-tutor.md` and `.research/tutor.md`. No `CLAUDE.md` / `AGENTS.md` in the repo.

Evidence base: every source file was read in full. `node --test test/` gives 18/18 passing. Live probes ran against a throwaway server (`TUTOR_HOME=<scratch>/review/home TUTOR_PORT=7401`, stopped afterwards). A fake `claude` on `PATH` stood in for the model, so no subscription usage. The synthetic 50k-file repo is in `<scratch>/review`, where `<scratch>` = `/private/tmp/claude-501/s/202435355903/scratchpad`.

---

## Blockers

### 1. Any website you visit can drive the server (CSRF): shut it down, register any repo, start paid rescans, write global rules
- `src/server.ts:126` only checks `Host`. A real cross-site request from `https://evil.example` to `http://127.0.0.1:7337` carries `Host: 127.0.0.1:7337`, so it passes. That check stops DNS rebinding, not CSRF.
- `src/server.ts:135-139` claims "browsers only send JSON bodies cross-origin after a preflight". The check is `content-type.includes("application/json")`. `Content-Type: text/plain;application/json` contains that text, and its MIME essence is `text/plain`. The Fetch spec (fetch.spec.whatwg.org, "CORS-safelisted request-header") says the parsed essence must be one of `application/x-www-form-urlencoded`, `multipart/form-data` or `text/plain`, and none of `; / =` are "CORS-unsafe bytes". So this is a no-preflight "simple request" that a page can send with `fetch(..., {mode: "no-cors"})`.
- Proof (live, port 7401):
  - `curl -X POST -H 'Origin: https://evil.example' -H 'Sec-Fetch-Site: cross-site' -H 'Content-Type: text/plain;application/json' --data '{"path":"<scratch>/review/victim"}' /api/projects` returned `200`. The victim repo then had `/.tutor/` appended to `.git/info/exclude` and a new `.tutor/` with `facts.md notes rules.md`.
  - The same request shape to `/api/shutdown` returned `200 {"ok":true}`, and the server was gone a second later.
- What else is reachable this way: `POST /api/projects/:id/rescan {"full":true}` (Opus runs over the whole repo on the user's subscription), `/ask`, `/open` (spawns processes), and `/feedback {"scope":"global",...}`. The last one is a persistent prompt injection into `~/.tutor/rules.md`, which every project's chat reads (`src/prompts.ts:23-30`).
- Project ids are not secret. `id = slug(basename(root)) + sha1(root)[:6]` (`src/registry.ts:24-26`), so knowing or guessing a path gives the id.
- Fix:
  - In `route()`, reject any non-GET request whose `Origin` header is present and is not `http://127.0.0.1:<port>` or `http://localhost:<port>`. Also reject `Sec-Fetch-Site: cross-site`.
  - Compare the content-type essence exactly: `ct.split(";")[0].trim().toLowerCase() === "application/json"`.
  - Add a test for both checks (there is no server test today).

### 2. Refresh silently skips changes to files with non-ASCII names
- `src/notes.ts:81` and `src/notes.ts:181` run `git diff --name-only` without `-z`. With git's default `core.quotePath`, `lib/café.ts` comes back as `"lib/caf\303\251.ts"`, so `areaOf` never matches it.
- Proof (`<scratch>/review/probe-correct.ts`): after a commit touching `lib/café.ts`, staleness gave `changedAreas: [], newFiles: 1` and `areasToRebuild(...)` gave `[]`. The banner says "1 new file", and Refresh rebuilds nothing for the area that changed.
- Fix: `git diff -z --name-only base HEAD` and split on `\0`, the same way `src/areas.ts:57` already does for `ls-files`. Put it in one `changedFiles(root, base)` helper used by both call sites (see blocker 3).

### 3. Lockfile, image or other noise-only commits mark areas as changed and Refresh rebuilds them
- `src/notes.ts:87-91` (staleness) and `src/notes.ts:121` (`areasToRebuild`) map every changed path through `areaOf`. They never apply `isNoise` (`src/areas.ts:44`), so files that planning excluded still count as changes.
- Proof (`<scratch>/review/probe-lock.ts`): a commit touching only `ui/package-lock.json` and `ui/logo.png` gave `changedAreas: ["ui"]`, and Refresh would rebuild `[ 'ui' ]`. That is an 8-minute Opus run (`AREA_TIMEOUT`, `src/notes.ts:38`) for a dependency bump.
- Fix: the shared `changedFiles()` helper filters with `isNoise` before mapping to areas.

### 4. On a large repo, editing one file can rebuild up to five unrelated areas (acceptance 5 does not hold)
- Refresh re-plans areas from current file sizes (`src/notes.ts:175`) and rebuilds every area whose file list moved (`src/notes.ts:112-124`).
- Above about 96 MB of code, the 80-area cap kicks in. `src/areas.ts:135-150` then folds the *smallest* area into the next match, falling back to `areas[0]`, the next-smallest area overall. A few bytes of growth anywhere changes which area is smallest, and the merges cascade.
- Proof (`<scratch>/review/perf2.ts`, 50k files / 326 MB): 20 single-file edits of +3 KB each reshaped `0,2,0,2,4,0,5,4,0,3,5,2,5,0,5,0,0,0,0,5` areas. Each reshaped area is a full Opus area run.
- Fix (see Code-judo J4): make areas sticky. Refresh reuses `old.areas` and only maps changed files onto them. New unowned files go to the area with the longest matching prefix. Only "Full rescan" re-plans.

### 5. After a failed or interrupted build, the UI has no way to retry
- `src/notes.ts:74` turns a stored `status: "building"` (server restarted mid-build) or `"failed"` into `state: "failed"` and returns before computing any changes. Meanwhile `notesReady()` (`src/notes.ts:250-253`) stays `true` because the old `builtAtCommit` and `overview.md` are still there.
- In `web/app.js`:
  - `renderBody` shows the card only when `!n.ready` (`:228`).
  - The banner needs changes or `failedAreas` (`:193-207`).
  - So the page shows a "notes failed" pill and nothing else: no Rescan button and no error text.
- Proof (live): I wrote `meta.json` with `status: "building"`, a valid `builtAtCommit` and an `overview.md`. `GET /api/projects/:id` returned `{"state":"failed","ready":true,"failedAreas":[],"changedAreas":[],"newFiles":0}`, which hits none of app.js's branches that render a button.
- The same state also comes from a failed overview step: `startBuild`'s `.catch` (`src/notes.ts:159-164`) sets `status: "failed"` after area notes were already rewritten and deleted (`:205`). The chat then keeps answering from a mix of old and new notes.
- Fix: the banner shows "Last scan failed: <error> · Full rescan" whenever `n.state === "failed"`. Better, fix the model itself (J2).

### 6. A cut-off marker shows up on screen as raw `[[check: …` text (breaks acceptance 7)
- `MarkerFilter.end()` (`src/markers.ts:77-81`) returns whatever it is still holding, unchanged. `quickAnswer` emits that as a `delta` (`src/session.ts:191-195`), and `check()` does the same (`:262-263`).
- Proof: `"Not sure, let me double-check.\n[[check: retry timing]"` (one closing bracket, or a reply truncated by an error) is shown verbatim with `markers: 0`. `"Noted. [[remember: global; rule; short answers"` is shown verbatim too.
- Fix: in `end()`, if the held text matches `/^\[\[\s*(check|remember)\s*:/i`, parse it as a marker (or drop it) instead of releasing it. Add that case to `test/markers.test.ts`.

### 7. "Wrong…" with "everywhere" on writes a project-specific fact into the global rules for every repo
- `web/app.js:332` sends `kind: "facts"`, and `:340` takes the scope from the shared `everywhere` toggle. `src/memory.ts:85` then forces `kind = "rules"` for global scope.
- So "refunds go through the ledger service" becomes a global *rule* that is injected into every other project's prompt (`src/prompts.ts:25`).
- Fix: "Wrong…" always saves to project facts and ignores the toggle (there are no global facts). Keep the toggle for the three rule chips only.

### 8. A global rule learned in one project doesn't reach other open projects until their next New chat
- `remember()` and `feedback()` push "Memory updated" only onto `this.pending` (`src/session.ts:221`, `:232`) and only respawn this session's checker (`:222`, `:233`).
- Only the drawer path fans out to every session (`src/server.ts:169-170`).
- The spec says memory updates apply immediately. Projects B and C keep answering with their old global rules, and their spare checkers keep their old system prompts.
- Fix: J1 (one broadcast that every memory write goes through).

### 9. "Check the code" under an older answer checks the latest question instead
- The chip calls `ask("", true)` without saying which answer it belongs to (`web/app.js:303`). The server re-checks "the last user message" (`src/session.ts:138-146`).
- Fix: send the message id. The server checks the user message just before that id, with that answer as `quickAnswer`.

### 10. Saving the Rules drawer while an AI memory update is running loses the hand edit (lost update)
- `updateMemory` reads the file, waits 1–20 s for the model, then writes (`src/memory.ts:89-106`).
- `writeMemory` (the drawer `PUT`) writes directly and skips the per-file queue (`src/memory.ts:56-63`). The spec's "one update runs at a time per file" holds only between AI updates.
- Proof (`<scratch>/review/probe-mem.ts`, with a fake `claude` that answers after 1 s):
  - right after the drawer save: `"- use examples from billing\n- hand edit saved from the Rules drawer\n"`
  - after the AI update lands: `"- answers in one sentence\n"` (the hand edit is gone)
- The reverse also happens: the drawer was loaded before the AI update, so saving it overwrites the AI's new line.
- Fix: compare-and-swap.
  - `PUT /api/rules` sends the `base` text it loaded. The server returns 409 if the file changed since, and the drawer reloads.
  - `updateMemory` re-reads the file before `writeAtomic` and re-runs (or fails) if it changed while the model was working.
  - Both run inside `serialize(file, …)`.

### 11. Every status poll blocks the whole server for ~130–200 ms per big repo, which stalls streaming answers
- The UI polls `/api/projects` every 5 s (`web/app.js:578`), and every 1.5 s during builds (`:476-497`).
- For each registered project, `projectStatus` parses `meta.json` three times (`src/server.ts:60`, `src/notes.ts:73`, `:251`). It runs two *synchronous* git commands (`src/util.ts:18-24` via `src/notes.ts:80-81`) and calls `areaOf` per changed file. `areaOf` does `files.includes` over every explicit list (`src/areas.ts:168`), which is O(areas × files).
- Measured on a real 50k-file git repo (numbers in Performance):
  - `GET /api/projects/:id` takes 130–148 ms.
  - `/api/health` took 0.56 s while 4 status polls were in flight, so the event loop is blocked and SSE deltas for any open chat stall the same way.
  - With N registered big repos, each 5 s poll blocks for N × ~150 ms.
- Fix:
  - Cache staleness per project, keyed by `(HEAD sha, builtAtCommit)`. Re-check only `git rev-parse HEAD` (~5 ms) or the mtime of `.git/HEAD` / the ref.
  - Use async `execFile` for git on the server.
  - Build a `Map<path, slug>` once per meta load so `areaOf` is O(1).

---

## Code-judo / simplification

These count as presumptive blockers under the approval bar. Each deletes real code, and J1/J2 also remove the cause of blockers 5 and 8.

**J1. One owner for "memory changed".**
- Today the same "Memory updated (label)…" string and spare-respawn is written three times: `src/session.ts:221`, `:232`, `:239`.
- The label is computed twice: `src/memory.ts:87` and `src/server.ts:168`.
- The fan-out exists only in the server's drawer route (`src/server.ts:169-170`).
- Simpler shape: `memory.ts` exposes `onMemoryChange((scope, projectId?, label, text) => …)`, and `writeMemory`/`updateMemory` both fire it. The session manager subscribes once: global scope → every session, project scope → that session.
- This deletes `Session.memoryEdited`, the bookkeeping in `feedback()`/`remember()` and the loop in the server, and fixes blocker 8.

**J2. One derived notes status instead of four overlapping ones.**
- Today there are four:
  - `Meta.status` with a persisted `"building"` (`src/notes.ts:13`, `:190`)
  - the in-memory `builds` phase (`:56-65`)
  - the remap at `:74`
  - `notesReady()` (`:250`)
- The UI then combines `state` and `ready` in three places (`web/app.js:98-104`, `:185-207`, `:228`), which is where blocker 5 comes from.
- Simpler shape:
  - `meta.json` records only the last *good* build (`builtAtCommit`, `areas`) plus `lastError`.
  - "building" comes only from the in-memory map.
  - The server returns one `notes.status: "none" | "building" | "ready" | "stale" | "failed"` plus `usable: boolean`.
  - The UI switches on `status`. The `"building" → "failed"` remap and `notesReady`'s separate file probe go away.

**J3. `quickAnswer` re-implements `ClaudeProc.ask`.**
- `src/session.ts:175-215` hand-rolls the on/off listener dance, the error path and the send-throws path that `ClaudeProc.ask` already handles (`src/claude.ts:129-150`).
- `check()` in the same file already uses `ask` (`src/session.ts:260`).
- Simpler shape: one helper `streamTurn(proc, prompt, deltaEvent, emit) → {shown, markers, result}` (`proc.on("text")` → `await proc.ask(prompt, timeout)` → `off` → `filter.end()`), used by both the quick path and the check path.
- About 40 lines go, and the quick path gets the timeout it lacks today (see Risks).

**J4. Sticky areas plus an explicit ownership map.**
- The `kind: "dir" | "files"` split causes branching in `areaOf`, `areaFiles`, `areaPathspecs`, `sameArea` and the fold loop. The loop converts `dir` → `files` by re-filtering all 50k files on every fold (`src/areas.ts:143-147`), which is why planning takes 633 ms.
- Together with replanning on every refresh, this causes blocker 4.
- Simpler shape:
  - Plan only on a full rescan.
  - Store `files` explicitly for every area.
  - Derive `owner: Map<path, slug>` once at load.
  - Refresh = changed files → owner lookup. Unowned new files → the area with the longest common prefix.
  - Then `sameArea`/`areasToRebuild`'s reshape logic (`src/notes.ts:112-124`) and the `dir`/`files` dual mode disappear.
- Also replace the `areas[0]` fallback (`src/areas.ts:142`) with "merge the smallest sibling pair under the same parent". On 50k files it builds areas like `apps (top files)`: 48.9 MB spread over 130 packages, of which the note writer sees only the top 300 files (`src/notes.ts:128`).

**J5. CLI repeats the server's registration, and `.tutor` has three sources of truth.**
- `src/cli.ts:60-62` runs `resolveRepo` / `ensureExcluded` / `initProjectDir`, then POSTs to the server, which does all three again (`src/server.ts:83-88`).
- The CLI only needs to POST the path. The server already returns the `NotGitRepoError` message as a 400.
- The `.tutor` location is derived in three places: `src/paths.ts:33`, `src/notes.ts:43`, `src/memory.ts:26`. Keep one `tutorDirOf(project)`.

**J6. `server.json` is written but never read.**
- Written at `src/server.ts:246`, deleted at `:231`, and no reader exists (grep shows no other reference).
- A second server instance with the same `TUTOR_HOME` overwrites it and deletes it on exit. I saw this happen to the 7399 server's file (see Risks).
- Delete it, or have `tutor stop` / `status` read it for the pid when health fails.

---

## Performance

All numbers from `<scratch>/review/perf.ts`, `perf2.ts` and `perf3.ts`. The synthetic monorepo is 50,000 files, 326 MB logical size, ~962 natural areas, deterministic. On-disk repo `<scratch>/review/big` (50k tracked files), Node v26.14.0.

| What | Measured | Path |
|---|---|---|
| `planAreas`, no 80-cap | 34.7 ms (962 areas) | build start |
| `planAreas`, default (fold to 80) | **633 ms**, synchronous on the server thread | build start; refresh |
| `listRepoFiles` (`ls-files -z` + 50k `statSync`) | 182 ms, synchronous | build start |
| `meta.json` size / `JSON.parse` | 1.6 MB / 1.2 ms (×3 per status call) | every poll |
| `staleness`, 0 commits behind | 18 ms | every poll |
| `staleness`, after a 2000-file commit | **160–204 ms** (of which `areaOf` × 2000 = 117 ms) | every poll |
| `GET /api/projects/:id` and `GET /api/projects` (1 big repo) | **130–148 ms** | every 5 s per tab |
| `/api/health` with 4 status polls in flight | **0.56 s** (event loop blocked) | any request, SSE included |
| `areasToRebuild`, 2000 changed | 15 ms | refresh |
| `topNotes` per question (80 notes × 60 lines, 540k chars) | 4.8 ms | per question when notes > 60k chars |
| Area quality after fold | 70 of 80 areas over the 1.2 MB budget; 75 span >1 package; worst 48.9 MB / 130 packages | build |
| Replan churn | 0–5 areas reshaped per single-file edit (20 samples) | refresh |

- Default path (status polling) is the regression: blocker 11.
- The question path is fine: `notesForPrompt` reads the note files once per chat spawn (`src/session.ts:61`), and per-question retrieval costs 4.8 ms.
- Not measured (no `claude` spawned on purpose):
  - first-token latency (acceptance 6)
  - check-worker latency
  - build wall time and subscription usage per area
  - memory/CPU of live processes: up to 3 sessions × (chat + spare + one in-flight checker), plus 4 build workers, so ~13 `claude` processes at peak.

---

## Risks / questions

- **Code-check sandbox.** `claude --help` (2.1.285) says `--restricted` "confines the file tools to the working directories (--add-dir included)" and removes code-running tools. I did not verify how it treats symlinks inside the repo that point outside it. Needs one live probe with a symlinked `~/.ssh`-style target.
- **Prompt injection reaches persistent memory.** Repo content can flow into area notes, then the chat system prompt, then a `[[remember: global; …]]` from the chat. That marker is applied automatically with no user confirmation (`src/session.ts:157-160`, `:217-227`), and global rules are injected into every project. Consider confirming global-scope remembers in the UI.
- **Worktrees.** The registry root is the *main* checkout (`src/server.ts:87`). The checker's `cwd` and the staleness `HEAD` both come from it (`src/session.ts:75`, `src/notes.ts:80`). A user in a feature worktree gets "double-check from the real code" answers from the main checkout's working tree, which may be another branch. Is that intended? The spec only says "notes are about the repo".
- **No timeout on the warm chat turn.** `quickAnswer` calls `chat.send` directly (`src/session.ts:210`) with no timer. A hung process leaves the project at "Still answering the last question." (`:131-133`) until New chat, and the UI disables New chat while streaming (`web/app.js:561`). J3 fixes this.
- **Shutdown mid-build.** `runOnce` children are not tracked (`src/notes.ts:140`, `:212`). `shutdown()` exits after 300 ms (`src/server.ts:234`). Whether orphaned `claude -p` runs keep going (and keep using the subscription) after stdin closes is not verified.
- **Stale server after code changes.** `/api/health` returns `version`, but the CLI ignores it (`src/cli.ts:32-39`). After editing the source behind `npm link`, the old server keeps running the old code.
- **Silent JSON fallback.** `readJson` returns the fallback on *any* parse error (`src/util.ts:39-47`). A hand-corrupted `projects.json` reads as empty, and the next `addProject` overwrites it, losing every registration (`src/registry.ts:29-40`). Fall back only on ENOENT.
- **Browser mitigations.** Chrome's local-network-access protections might block some cross-site requests to 127.0.0.1. I did not verify current behaviour, and blocker 1 must not rely on it.
- **Deploy/rollout (3f).** No database and no migrations. `meta.json` has `version: 1`, but nothing checks it (`src/notes.ts:12`, `:48`), so a future format change has no upgrade path. The UI and server ship together, so there is no API skew.
- **Concurrency (3e) beyond blocker 10:**
  - Builds are de-duplicated per project in memory (`src/notes.ts:155`).
  - Registry writes happen only in the server process. The CLI goes through the API, so a single writer holds.
  - `reset()` during an in-flight ask from a second tab clears the transcript mid-turn (`src/session.ts:90-95`). That is an edge case.
- **Acceptance criteria not re-verified here.** Criteria 4, 6, 7, 8 and 9 need real `claude` runs. The plan marks Task 13 (end-to-end) done, but the repo has no record of its results.
  - Verified live: criterion 11 (Host 403).
  - Verified by tests: 1, 2, 12.
  - Verified by code: 10, line cap only (`src/memory.ts:104`).
- **Test realism (3h).**
  - Each existing test would fail if its unit were reverted (marker filter, planner, refresh selection, exclude/worktree, registry, retrieval).
  - Not covered: the Host/Origin/content-type guard (where blocker 1 lives), staleness mapping (blockers 2, 3), memory normalize/cap/serialization (blocker 10), and the session marker → action flow (blockers 6–8).
  - A fake `claude` on `PATH` (as in `<scratch>/review/fakebin/claude`) makes session tests cheap and free of subscription usage.
- **Side effects of this review on the existing scratchpad.** My first probe server briefly shared the 7399 test server's `TUTOR_HOME`:
  - I added a `victim` project to its `projects.json`, then removed it.
  - Stopping my server deleted that home's `server.json` (nothing reads it, per J6).
  - I overwrote `<scratch>/server.log`.
  - The 7399 server itself was not touched and is still listening.

---

## Suggested improvements

- A malformed `%` escape returns 500 and logs a stack trace (`src/server.ts:91`, `:177`; live: `/api/projects/%E0%A4%A` → `500 URI malformed`). Catch `URIError` → 400.
- The tokenizer is ASCII-only and doesn't split camelCase (`src/notes.ts:293`):
  - `tokenize("как работает возврат платежа?")` → `[]`
  - `"café"` → `"caf"`
  - `"getUserById"` → one token
  - Use `/[\p{L}\p{N}_]{3,}/gu` and split camelCase before lowercasing.
- `normalizeMemory` turns a model preamble into a rule and drops lines starting with `#` (`src/memory.ts:42-49`; `"Here is the updated file:"` → `"- Here is the updated file:"`).
  - The 25-word cap isn't enforced after compression (`:103-104`) or on drawer saves (`:56-63`).
- A reply that is only a marker produces an empty tutor bubble with chips (`src/session.ts:203`). Skip pushing an empty message.
- `refreshAfterNotes` does nothing if the session is busy, so the chat keeps the old notes until New chat (`src/session.ts:102`). It also respawns processes after a *failed* build (`src/server.ts:197`).
- Drawer Save PUTs all three files even when they haven't changed. Each PUT queues a "Memory updated" block and respawns the spare checker (`web/app.js:525-537`, `src/server.ts:169-170`). Send only the changed ones.
- Dead code:
  - `m.live` is never set (`web/app.js:283`)
  - `BuildProgress.full` is never read (`src/notes.ts:26`, `:186`)
  - `ClaudeProc.opts` is never read (`src/claude.ts:56`)
  - the `"exit"` event has no listener (`src/claude.ts:85`)
  - `ProcOptions.model` is never passed (`src/claude.ts:13`)
- `DELETE /api/projects/:id` has no UI or CLI caller (`src/server.ts:180`). Add "Remove" to the sidebar, or drop the route.

---

## Docs freshness

- `README.md` appeared in the repo during this review. It isn't in my first listing, although its mtime is 20:23. It matches the code: commands match `src/cli.ts:11-19`, env vars and defaults match `src/util.ts:9-15` and `src/claude.ts:18`. Its "refresh notes for changed parts" line inherits blocker 4.
- The spec's storage line `areas: [{ slug, title, paths[] }]` (`.specs/2026-12-14-tutor.md:59`) is stale. The real shape is `{ slug, title, kind, dir, files, bytes }` (`src/areas.ts:14-23`).
- Spec acceptance 5 ("Refresh rebuilds only that area") is not true on large repos (blocker 4). Update it after J4.
- The spec security row "Bind 127.0.0.1, Host-header check" (`:156`) and the claim at `src/server.ts:135-136` should be rewritten once Origin checking lands (blocker 1).

---

TLDR: 11 blockers, 6 code-judo items, 1 performance summary, 13 risks, 7 suggestions and 4 docs items. Over 15 items, so per the review method the full TLDR is in its own file: `/Users/aashu/coding/my-attempts/tutor/.plans/2026-12-14-tutor-review-problems.md`.

## Verdict: **Block**

A cross-site CSRF hole on the exact threat the spec names, a lost-update race on memory files, and several refresh and UI correctness bugs (non-ASCII paths, noise files, replan churn, failed-state dead end, marker leak) each fail the approval bar. So does the measurable blocking of the default status-poll path. The structure is small and readable (no file near 1k lines), but J1–J4 remove the root causes of blockers 4, 5, 8 and 11 and should land with the fixes.

---

# Round 2 (re-review of the 11 blocker fixes)

Scope: only the changed code and its callers. That is `src/server.ts` route guard and `projectStatus`; `src/notes.ts` `changedFiles` / `staleness` / `runBuild`; `src/areas.ts` `areaIndex` / `refreshPlan`; `src/markers.ts` `end()`; `src/memory.ts` `writeMemory` / `commit` / `onMemoryChange`; `src/session.ts` `ask` / `feedback` / `memoryChanged` / the manager subscription; `web/app.js` banner, chips, drawer, `ask`; and the tests.

Setup:
- `node --test test/`: 21/21 pass.
- Live probes ran on a throwaway server: `TUTOR_HOME=<scratch>/review/home2 TUTOR_PORT=7401`, stopped afterwards. The 7399 server and its home were not touched.
- A fake `claude` stood in for the model. No real model runs.
- Scripts are in `<scratch>/review/`: `probe-mem2.ts`, `perf-r2.ts`, `probe-r2.ts`.

## Blocker status

| # | Blocker | Status | Evidence |
|---|---|---|---|
| 1 | CSRF | **Fixed** | `src/server.ts:139-144`. Live: evil Origin + `text/plain;application/json` → 403; evil Origin + `application/json` → 403; `Origin: null` → 403; no Origin + `text/plain;…` → 415; own origin (`127.0.0.1` and `localhost`) + JSON → 200. |
| 2 | Non-ASCII names missed | **Fixed** | `src/notes.ts:68-71` (`-z`). Live: editing `lib/café.ts` gives `changedAreas:["lib"]`. |
| 3 | Noise files trigger rebuilds | **Fixed** | `src/notes.ts:70` filters with `isNoise`. Live: a lockfile + PNG commit gives `changedAreas:[]`. |
| 4 | Replan churn | **Fixed** for edits; **new problem** for new folders (see R2-1) | `refreshPlan` (`src/areas.ts:190-202`). 20 single-file edits on 50k files reshape `0,0,…,0` areas (was 0–5). |
| 5 | Failed scan has no retry button | **Fixed** | `web/app.js:193-197` shows Refresh / Full rescan for `ready && failed`. `staleness` now computes changes for the failed state (`src/notes.ts:80`). `runBuild` refreshes from the last good base (`:193`). |
| 6 | Cut-off marker shown on screen | **Fixed** (it now over-drops a little; see Suggestions) | `src/markers.ts:77-90`. New test at `test/markers.test.ts:48`. |
| 7 | "Wrong…" + everywhere writes global rules | **Fixed** | `src/session.ts:228-230` forces project scope for facts; `web/app.js:337` always sends `"project"`. |
| 8 | Global memory doesn't reach other sessions | **Fixed** | One broadcast: `src/memory.ts:84-89` → `src/session.ts:313-315` → `memoryChanged` (`:111-117`). The server loop and the `memoryEdited` copies are gone (grep finds nothing). |
| 9 | "Check the code" checks the wrong question | **Fixed** | `web/app.js:308` sends `recheckId: m.id`; `src/session.ts:143-151` finds the user message before that id. |
| 10 | Drawer save lost to an AI update | **Fixed** | `src/memory.ts:96-105` serializes writes and compares with `base`; `src/server.ts:170` returns 409. Live (`probe-mem2.ts`): a save during an AI update gets `MemoryConflictError` and the AI's text survives. A save with a fresh base succeeds, and the AI reads inside the same queue. |
| 11 | Status poll blocks the server | **Fixed** | `src/notes.ts:76-110` (async git, cached per HEAD/build, `areaIndex` map). Live on 50k files with 2000 changed: `GET /api/projects/:id` takes 12–15 ms (was 130–148); `/api/health` with 4 polls in flight takes 7 ms (was 560). `areasToRebuild` with 2000 changed: 4.1 ms. |

## New blockers

### R2-1. A new top-level folder never gets its own area; it is silently folded into "Repo root (top files)"
- **What happens.** `areaIndex`'s last fallback (`src/areas.ts:178`) matches any `files` area whose `dir` is a prefix of the path. The root top-files area has `dir: ""`, which is a prefix of every path. Almost every repo has one, because a root README or `package.json` creates it.
- **Why it matters.** `refreshPlan`'s "unowned file → return null → re-plan" branch (`src/areas.ts:195-196`) can therefore never trigger in a normal repo. Every new folder, of any size, is appended to the root area until someone runs a full rescan.
- **Proof (`perf-r2.ts`, `probe-r2.ts`):**
  - The test fixture repo (README at root) plus a new `tools/e.ts` of 5 KB (5× `maxBytes`) returns a plan, not `null`. The root area grows to 5050 B.
  - On a real repo, adding a 60 KB `newsvc/` folder (2× `maxBytes`) gave staleness `changedAreas:["repo-root-top-files"], newFiles:0`. So the banner says "1 area changed" instead of "new files".
  - The `null` branch is only tested on a repo with no root files (`test/areas.test.ts:73`), so the test misses this.
- **Result.** A big new service gets described inside the "root files" note, which sees only the top 300 files by size (`src/notes.ts:145`). The spec's "rebuild … new areas" never happens on Refresh.
- **Fix:**
  - In `refreshPlan`, only accept a new file into a `files` area when its parent folder *is* that area's `dir` (a new loose file). Otherwise return `null`.
  - Also return `null` when any area grows past `maxBytes` × 1.5.
  - Add a test with a root README plus a new folder.

No other new blockers.
- The CLI still works without an Origin header.
- The same-origin UI passes the new guard (checked live with both allowed origins).
- `projectStatus` going async did not break any route (all callers `await` it: `src/server.ts:152`, `:157`, `:179`, `:187`, `:198`).

## Suggestions (round 2, non-blocking)

- **`MarkerFilter.end()` drops real text** whenever the held tail starts with `[[` followed by any prefix of "check"/"remember", including an empty one (`src/markers.ts:81-83`):
  - `"Use [[c-style arrays like int[[n"` → `"Use "`
  - `"x [[1, 2], [3"` → `"x "`
  - This only happens when a reply ends inside an unclosed `[[`, which is rare. Tighten it: only drop when the tail matches `/^\[\[\s*(check|remember)\s*:/i`, or when it is short (≤ 11 chars) *and* a prefix of `[[check:` / `[[remember:`.
- **`refreshPlan` takes 202 ms (synchronous) on 50k files** because of `owner.files.includes` (`src/areas.ts:197`). It runs once per refresh, versus 633 ms for `planAreas` before. A `Set` per area makes it linear.
- **On a 409, the drawer only shows "Reopen Rules and try again"** (`src/memory.ts:100`). Reopening calls `loadMemory()`, which replaces the user's typed text (`web/app.js:524`), so the edit is lost anyway. Return the current file text with the 409 and show it next to the user's text.
- **`forceCheck` is now dead on the server** (`src/server.ts:114`, `src/session.ts:155`): the UI no longer sends it. Drop it, or keep it for API clients on purpose.
- **A chat `[[remember: global; fact; …]]` still becomes a global *rule*** (`src/memory.ts:118`). The chip path coerces facts to project scope in `Session.feedback` (`src/session.ts:229`) rather than in `updateMemory`, so the two paths now behave differently. Put the rule in one place (`updateMemory`).
- **Tests don't cover the new guards.** There is no test for the Origin / content-type check or for the `base` → `MemoryConflictError` path. Both were verified live here, but a revert wouldn't fail `node --test`. Add a small server test (start on a random port with a temp `TUTOR_HOME`) and a memory test using a fake `claude` on `PATH`.
- **Carried from round 1, unchanged:** no timeout on the warm chat turn (`src/session.ts:175-215`). Also J2 (single status value) was not done. The failed-state banner now covers the symptom.

## Round 2 verdict: **Block**

- All 11 round-1 blockers are closed, and each was verified live or by probe.
- One new correctness blocker remains: R2-1, introduced by the blocker 4 fix. It is small and local to `refreshPlan` / `areaIndex`. Under the approval bar a correctness bug still blocks. Fix it and add a test with a root README plus a new folder; with only the suggestions left, this becomes **Approve with changes**.

## Fix status (after round 2)
Nothing is committed (the user's rules forbid committing without permission), so there are no SHAs; fixes are in the working tree.
- Blockers 1–11: fixed (verified in round 2).
- R2-1 (new top-level folder never gets its own area): fixed. `refreshPlan` only lets a top-files area take new loose files of its own folder and re-plans when an area outgrows 1.5× the size limit; tested in `test/areas.test.ts` ("refresh re-plans when a new folder appears beside root files").
- Suggestions also done: unclosed `[[` text at the end of a reply stays visible (tested); `refreshPlan` uses a Set; facts are always project-scoped inside `updateMemory`, which also covers chat "remember everywhere" facts.
- Left as follow-ups: keep typed text after a 409 in the Rules drawer; drop the unused `forceCheck` request field; tests for the Origin guard and the 409 path; a timeout on warm chat answers; the simplification items listed above.
