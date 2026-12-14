# Thermo-nuclear review: UI makeover + images

Target: web/index.html, web/style.css, web/app.js (858 lines), web/js/{icons,ui,images}.js, src/images.ts, test/images.test.ts, image paths in src/claude.ts, src/server.ts, src/session.ts. Reviewed as whole files (repo has no commits). Reviewer wrote the code: assumptions re-derived from the current files, including the parallel worktree session's later edits to server.ts/session.ts.

## Assumptions audit (3a)
- `claude` accepts image blocks over stream-json — verified twice: direct CLI run returned "Red"; live server ask returned "Red." (sse1.txt).
- Server keeps passing images after the worktree session's edits — verified: src/session.ts:158 (re-check uses question.images), :167, :171, :177, :221, :264; src/server.ts:135-144.
- The 5 s poll doesn't pull image-heavy transcripts — verified: GET /api/projects/:id returns status only (src/server.ts:211); only POST open returns transcript (src/server.ts:220).
- Big screenshots are shrunk before upload — verified in headless Chrome: 4000×3000 PNG → JPEG 1568×1176, 245,796 base64 bytes.

## Blockers
1. **Dead helper + hand-wired icons (structural).** `hydrateIcons()` (web/js/icons.js:36) matched nothing because index.html had no `data-icon` attributes, while app.js set 8 icons by hand. Fix: static icons moved to `data-icon` in index.html, the 8 assignments deleted. **Fixed.** Verified: 0 `[data-icon]` elements without an svg.
2. **Esc inside a menu also closed the drawer/lightbox behind it.** The menu's capture-phase key handler (web/js/ui.js) closed the menu, then the document Esc handler (web/app.js, keys section) saw no `.menu` and closed the drawer too. Fix: `e.stopPropagation()` on Esc in the menu handler. **Fixed.**
3. **Acceptance 8 asked for a unit test that the code check sends images; there is none.** test/images.test.ts would catch a revert of `userContent`, but not `Session.check()` dropping its `images` argument. **Not fixed:** src/session.ts is now owned by the parallel worktree session and Session spawns real `claude` processes (no seam to inject a fake without restructuring that file). Covered end to end instead: re-check of an image answer returned "Red. The quick answer was right." (sse3.txt). Follow-up: add a `ClaudeProc` factory seam in Session and a test.

## Risks / questions
- **Server memory grows with images.** User messages keep their images in `Session.transcript` (src/session.ts:164) for the life of the server; only New chat clears them. ~250 KB–4.7 MB per image. Fine for one person's local use; a cap (keep images on the last N user messages) belongs in session.ts.
- **Each follow-up re-sends earlier images' tokens** inside the long-lived chat process. Inherent to keeping images in context; acceptable.
- Security pass (3c): local-only server; ask route keeps the host/origin/content-type checks (src/server.ts request guard). Images validated server-side (type allowlist + base64 regex) before reaching the transcript or `<img src=data:…>`. No RLS/tenancy in this app.
- Performance (3d): no database. Payload measured above. Concurrency (3e): one answer at a time per session (`busy` guard, unchanged). Deploy (3f): N/A, local app; `node --watch` reloads src, web files are read per request.

## Suggested improvements
- The `user` SSE event echoes the images straight back to the browser that just sent them; the client could render its local copies and the server could omit them from that event.
- While notes build, `renderBody()` runs on every poll and rebuilds the message list, which drops an open "Wrong…" box and resets scroll (pattern predates this change).
- app.js is 858 lines; if it grows, the composer/attachments section (~135 lines) is the natural next module.

## Docs freshness
- README "Use" section doesn't mention images or the login-item script (`./service.sh install`). Worth a line each.

## TLDR
Blockers
1. **Icon setup was half dead code.** A helper meant to fill icons from the page matched nothing while app.js wired icons by hand. Fixed: icons now come from `data-icon` in the page.
2. **Pressing Esc in a menu also closed the panel behind it.** The key event leaked past the menu. Fixed.
3. **No automated test proves the code check receives images.** Only the format helper is unit-tested; the wiring was proven by a live re-check that read the image. Not fixed (the session file is owned by the parallel worktree work and has no test seam).

Risks / questions
- **Images pile up in server memory until New chat.** Fine for local use; a cap would belong in session.ts.

Suggested improvements
- **Images are sent back to the browser that just sent them.** Wasteful on large screenshots.
- **The chat redraws every 1.5–5 s while notes build,** closing an open "Wrong…" box.
- **app.js is getting big (858 lines).** The composer section is the next split.

Docs freshness
- **README doesn't mention images or `./service.sh install`.**

## Verdict
Approve with changes — blockers 1–2 fixed and verified; blocker 3 left with a written reason and end-to-end proof. Second review pass over the fixed files found no new blockers.
