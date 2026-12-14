# TLDR: tutor review problems

Full review with evidence: `/Users/aashu/coding/my-attempts/tutor/.plans/2026-12-14-tutor-review.md`

## Blockers

1. **Any website you have open can shut tutor down, add repos, start paid rescans or plant global rules.**
   - The server only checks the `Host` header, which a cross-site request passes. Its "JSON only" guard is a substring check (`src/server.ts:126`, `:135-139`). A page can send `Content-Type: text/plain;application/json`, which browsers send without asking first, and the server accepts it.
   - Tested: a cross-site-shaped request registered an arbitrary repo (writing into its `.git/info/exclude`), and another one stopped the server. The same works for `rescan` (uses the user's Claude subscription) and global `feedback` (writes rules into every project's prompt).
2. **Refresh ignores changes to files with accented or non-Latin names.**
   - `git diff --name-only` without `-z` quotes such names, so they never match an area (`src/notes.ts:81`, `:181`).
   - The banner says "1 new file", and Refresh leaves that area's note stale.
3. **A lockfile or image change makes an area "changed", and Refresh spends a full Opus run on it.**
   - Changed files are never passed through the noise filter (`src/notes.ts:87-91`, `:121`).
   - Tested: bumping `package-lock.json` plus a PNG triggered a rebuild of the `ui` area.
4. **On big repos, editing one file can rebuild up to five unrelated areas.**
   - Refresh re-plans areas from file sizes, and above 80 areas the merge order depends on byte counts (`src/areas.ts:135-150`, `src/notes.ts:175`).
   - Measured on 50k files: 0–5 areas reshaped per single-file edit. That wastes subscription usage and breaks the "only that area" promise.
5. **After a failed or interrupted scan, the page shows "notes failed" with no button to retry.**
   - The server reports `failed` but still `ready` (`src/notes.ts:74`, `:250`), and the UI only shows buttons for "not ready" or "changed" (`web/app.js:193-207`, `:228`).
   - The user can only recover through `tutor rescan` in a terminal. Meanwhile the chat answers from a half-updated mix of notes.
6. **A cut-off "[[check: …" marker can appear on screen.**
   - At end of stream the marker filter releases whatever it was holding back, unparsed (`src/markers.ts:77-81`, `src/session.ts:191-195`).
   - Breaks the spec's "no marker ever appears on screen".
7. **"Wrong…" with "everywhere" turns on puts a project fact into the global rules of every repo.**
   - The everywhere toggle applies to the Wrong… box too, and global memory is rules-only (`web/app.js:332`, `:340`, `src/memory.ts:85`).
   - A fact about one codebase then shapes answers in all other projects.
8. **A global rule learned in one project doesn't reach other open projects until New chat.**
   - Only the Rules drawer notifies all sessions. Chat "remember" and the chip buttons notify only the current one (`src/session.ts:221`, `:232` vs `src/server.ts:169-170`).
9. **"Check the code" under an older answer checks the newest question instead.**
   - The button doesn't say which answer it belongs to, and the server picks the last question (`web/app.js:303`, `src/session.ts:138-146`).
10. **Saving the Rules drawer while tutor is saving a memory loses one of the two edits.**
    - The drawer save skips the one-at-a-time queue that AI memory updates use (`src/memory.ts:56-63` vs `:89`).
    - Tested: the hand-typed rules were overwritten by the AI's version a second later. Combined with 8, the user can't tell which rules are actually live.
11. **With a large repo registered, the whole app freezes for ~150 ms every 5 seconds, and streaming answers stutter.**
    - Each status poll runs git synchronously and does a slow file-to-area lookup (`src/notes.ts:80-91`, `src/areas.ts:168`, `web/app.js:578`).
    - Measured on 50k files: a status call takes 130–148 ms, and a health check waited 0.56 s behind 4 polls. It grows with every registered repo.

## Code-judo / simplification

- **Memory-change handling is copied in four places, which is why bug 8 exists.**
  - The "Memory updated" message and checker restart are repeated in `src/session.ts:221`, `:232`, `:239` and `src/server.ts:168-170`.
  - One change event from `memory.ts`, broadcast by the session manager, replaces all four.
- **Four overlapping "notes status" flags cause bug 5.**
  - `Meta.status`, the in-memory build phase, the building→failed remap and `notesReady()` (`src/notes.ts:13`, `:56-74`, `:250`), which the UI combines in three places.
  - Replace them with one server-computed status: none, building, ready, stale or failed.
- **The quick-answer path re-implements the process helper the check path already uses.**
  - `src/session.ts:175-215` duplicates `ClaudeProc.ask` (`src/claude.ts:129-150`).
  - One shared `streamTurn()` saves about 40 lines and gives quick answers a timeout.
- **Areas should be planned once and then kept.**
  - Keeping areas stable between refreshes, with an explicit file→area map, removes the dir/files dual mode, the reshape comparison (`src/notes.ts:112-124`) and bug 4.
  - It also removes the 633 ms fold loop, which today merges unrelated folders into one 49 MB "area".
- **The CLI repeats the server's repo setup, and the `.tutor` folder path is worked out in three places.**
  - `src/cli.ts:60-62` vs `src/server.ts:83-88`.
  - `src/paths.ts:33`, `src/notes.ts:43`, `src/memory.ts:26`.
- **`server.json` is written but nothing reads it.**
  - Written at `src/server.ts:226-246`. A second server on the same home deletes it.

## Performance

- **Measured on a synthetic 50k-file / 326 MB repo:**
  - status poll: 130–200 ms, blocking the server
  - area planning: 633 ms
  - file listing: 182 ms
  - per-question note search: 4.8 ms (fine)
  - 70 of 80 areas exceed the size one note can cover
- **Not measured (no Claude runs on purpose):** first-word latency, double-check time, build cost per area, and the memory used by up to ~13 `claude` processes.

## Risks / questions

- **Unverified whether the double-check helper can follow a symlink in the repo to files outside it.**
  - The CLI help says `--restricted` confines file tools to the repo. Symlinks were not tested.
- **Malicious repo text could make tutor save a global rule without the user agreeing.**
  - "Remember" markers from the chat are applied automatically (`src/session.ts:157-160`, `:217-227`).
- **Users in a git worktree get their code double-checked against the main checkout, which may be on a different branch.**
  - Comes from `src/server.ts:87` and `src/session.ts:75`.
- **A stuck answer has no timeout, and New chat is disabled while it streams.**
  - `src/session.ts:210`, `web/app.js:561`.
- **Unverified whether `tutor stop` during a scan leaves Claude runs going in the background.**
  - Build processes aren't tracked (`src/notes.ts:140`, `src/server.ts:234`). If they keep running, they keep using the subscription.
- **After editing tutor's code, the old server keeps running the old code.**
  - The CLI never compares the server's version (`src/cli.ts:32-39`).
- **A corrupted `projects.json` is silently treated as empty, then overwritten.**
  - `src/util.ts:39-47`, `src/registry.ts:29-40`.
- **Browser-level protection for localhost requests wasn't checked and shouldn't be relied on.**
- **`meta.json` has a version number that nothing checks.**
  - A future format change has no upgrade path (`src/notes.ts:48`).
- **Clearing a chat from a second tab mid-answer clears it underneath the answer still being written.**
  - `src/session.ts:90-95`.
- **Acceptance 4, 6, 7, 8 and 9 were not re-run here (they need real Claude runs).**
  - The plan marks end-to-end testing done but has no recorded output.
- **The tests miss the security guard, freshness mapping, memory merging and the chat marker flow.**
  - Those are exactly where blockers 1–3, 6–8 and 10 are.
- **This review touched the 7399 test server's scratch files.**
  - A registry entry was added then removed, its `server.json` was deleted, and `scratchpad/server.log` was overwritten. The server itself was not touched.

## Suggested improvements

- **A broken `%` in a URL returns a 500 error and logs a stack trace.**
  - `src/server.ts:91`, `:177`. Should be a 400.
- **Questions in non-English words, accented words or camelCase names find no matching notes on big repos.**
  - The tokenizer is ASCII-only and doesn't split camelCase (`src/notes.ts:293`).
- **Memory cleanup can save a model preamble as a rule and drop lines starting with `#`.**
  - `src/memory.ts:42-49`. The 25-word limit is also not enforced after compression or on drawer saves.
- **A reply that is only a marker shows an empty answer bubble.**
  - `src/session.ts:203`.
- **After a rescan, the chat keeps old notes if it was busy when the scan finished.**
  - `src/session.ts:102`. It also restarts processes after a failed scan.
- **Saving the drawer re-sends all three files and restarts the checker three times.**
  - `web/app.js:525-537`.
- **Dead code and an unused delete route.**
  - Unused: `m.live`, `BuildProgress.full`, `ClaudeProc.opts`, the `exit` event, `ProcOptions.model`.
  - The "delete project" API has no button or command that calls it (`src/server.ts:180`).

## Docs freshness

- **The README (which appeared during the review) matches the code.**
  - Its "refresh changed parts" line inherits blocker 4.
- **The spec's `meta.json` area shape is out of date.**
  - It lists `paths[]`; the code uses `kind/dir/files/bytes` (`.specs/2026-12-14-tutor.md:59`).
- **Spec acceptance 5 doesn't hold on big repos.**
  - See blocker 4.
- **The spec's security row and the comment at `src/server.ts:135-136` overstate what the Host and content-type checks protect.**

## Verdict: Block
