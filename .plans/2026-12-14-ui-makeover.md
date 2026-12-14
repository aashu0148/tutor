# UI makeover + images — implementation plan

**Spec / source:** `.specs/2026-12-14-ui-makeover.md`
**Branch:** master (repo has no commits yet; do not commit — user's standing rule)
**Mode:** autonomous

## Progress
- [x] Task 1: Image type, validation and content-block builder (+ tests)
- [x] Task 2: Send images through ClaudeProc
- [x] Task 3: Server ask route accepts images (25 MB limit on that route)
- [x] Task 4: Session carries images to quick answer, check and re-check
- [x] Task 5: Prompt line about images
- [x] Task 6: New page markup (index.html) with theme bootstrap
- [x] Task 7: New stylesheet (style.css): tokens, light/dark, layout, components
- [x] Task 8: app.js: icons, theme switch, header/sidebar/drawer rework
- [x] Task 9: app.js: answer hover bar + ⋯ feedback menu
- [x] Task 10: app.js: composer with image attach / paste / drop, thumbnails, lightbox
- [x] Task 11: End-to-end verification in the running app

**Plan change (autonomous):** Task 8 also builds the worktree picker (`#btn-wt`, `?wt=` on per-project calls, 410 fallback, unavailable-repo state) per the worktree API contract.

## Dependencies
Task 2 needs 1. Task 3 needs 1. Task 4 needs 2 and 3. Task 5 independent. Tasks 6–7 independent of 1–5. Tasks 8–10 need 6–7 (and 10 needs 3 for the API shape). Task 11 needs all.

---

## Task 1: Image type, validation and content-block builder (+ tests)

**Depends on:** none
**Files:**
- Create: `src/images.ts`
- Create: `test/images.test.ts`
- Copy from (precedent): `test/markers.test.ts` (node:test + assert/strict style)

**Steps:**
1. In `src/images.ts` export:
   - `type ImageInput = { mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }`
   - `const MAX_IMAGES = 4`, `ALLOWED_TYPES` set.
   - `parseImages(raw: unknown): ImageInput[]` — `undefined`/`null` → `[]`; not an array → throw `Error("images must be a list")`; more than 4 → throw `"At most 4 images"`; each item must have `mediaType` in the allowed set and `data` a non-empty string matching `/^[A-Za-z0-9+/]+={0,2}$/` → otherwise throw `"Unsupported image"`.
   - `userContent(text: string, images: ImageInput[]): string | object[]` — no images → `text`; else `[...images.map(i => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })), { type: "text", text }]`.
   - `defaultImageQuestion(n: number)` → `"What can you tell me about this image?"` / `"...these images?"`.
2. Tests: empty/undefined → `[]`; 5 images throws; bad type throws; bad base64 throws; `userContent` with no images returns the string; with 2 images returns 3 blocks, images first, text last.

**Verify:**
```bash
node --test test/images.test.ts
# Expected: all pass, "fail 0"
```

**Out of scope:** resizing images on the server.

## Task 2: Send images through ClaudeProc

**Depends on:** 1
**Files:**
- Modify: `src/claude.ts` — `send(text, images = [])` writes `{ type: "user", message: { role: "user", content: userContent(text, images) } }`; `ask(text, timeoutMs, images = [])` passes them through.

**Verify:**
```bash
npm test
# Expected: fail 0
```
Escape hatch: the CLI was already tested accepting image blocks over stream-json (spec D1). If a real run errors on images, re-decide via the ladder, record it in the spec, continue.

## Task 3: Server ask route accepts images

**Depends on:** 1
**Files:**
- Modify: `src/server.ts` — `readBody(req, limit = 1_000_000)`; `handleAsk` calls `readBody(req, 25_000_000)`, parses `images = parseImages(body.images)` (map thrown errors to `HttpError(400, msg)`), allows empty text when images exist, passes `images` in the `ask` opts.

**Verify:**
```bash
npm test
# Expected: fail 0
```
Manual check happens in Task 11 (curl with a bad image type → 400).

## Task 4: Session carries images

**Depends on:** 2, 3
**Files:**
- Modify: `src/session.ts`
  - `Message` gains `images?: ImageInput[]`.
  - `ask(text, emit, opts: { forceCheck?; recheckId?; images?: ImageInput[] })`: if images and blank text, `text = defaultImageQuestion(n)`; push the user message with images; `quickAnswer(text, images, emit)` passes images to `chat.send`; `check(question, quick, what, emit, images)` passes images to `proc.ask`.
  - Re-check path: use `question.images ?? []`.
  - `recap()`: append ` (with N image(s))` for messages with images.

**Verify:**
```bash
npm test
# Expected: fail 0
```

## Task 5: Prompt line about images

**Depends on:** none
**Files:**
- Modify: `src/prompts.ts` — add to both `chatSystemPrompt` and `checkSystemPrompt`, right after the voice card / rules: "The user may attach images (screenshots of the app, errors, diagrams). Look at them closely and answer about what they show."

**Verify:** `npm test` → fail 0.

## Task 6: New page markup

**Depends on:** none
**Files:**
- Modify: `web/index.html` (precedent: itself — keep every existing element id used by `app.js`: projects, topbar, project-name, notes-pill, btn-new, btn-rules, banner, welcome, build-card, chat, messages, composer, input, send, drawer, drawer-close, mem-* ids, mem-save, mem-status, toast)

**Steps:**
1. Inline head script: read `localStorage.tutorTheme` (`system|light|dark`), resolve via `matchMedia('(prefers-color-scheme: dark)')`, set `document.documentElement.dataset.theme` before CSS paints.
2. Top bar gets icon buttons: `btn-new`, `btn-rescan` (menu), `btn-rules`, `btn-theme`; sidebar toggle `btn-side` for narrow screens.
3. Composer: `attach` button + hidden `file` input (`accept` png/jpeg/gif/webp, multiple), `attachments` thumbnail row, textarea, send; hint line below.
4. Add `drawer-backdrop`, `drop-overlay`, `lightbox` elements.

**Verify:** page loads in Task 11; `node --check web/app.js` after Task 8.

## Task 7: New stylesheet

**Depends on:** none
**Files:**
- Modify: `web/style.css` (rewrite; precedent: current file's class names used by `app.js`)

**Steps:** CSS custom properties for both themes (`[data-theme=light]`, `[data-theme=dark]`): bg, surface, raised, border, text, muted, accent, accent-soft, danger, shadow. System font stack. Sidebar 260 px; centred 760 px column; user bubble right; tutor answer plain; action bar `opacity:0` → `1` on `.msg:hover`, `:focus-within` and `@media (hover:none)`; popover menu; floating composer card with focus ring; thumbnails; drawer + backdrop; lightbox; drop overlay; toast; spinner; build card; reduced-motion respect; narrow screen (<860 px) sidebar off-canvas.

**Verify:** visual check in Task 11.

## Task 8: app.js — icons, theme, header/sidebar/drawer

**Depends on:** 6, 7
**Files:**
- Modify: `web/app.js` (precedent: its own `renderHeader`, `renderProjects`, drawer code)

**Steps:** `ICONS` map (plus, refresh, book, sun, moon, monitor, copy, search-code, more, paperclip, send, x, check, image, menu); `icon(name)` helper. Theme: `applyTheme(pref)`, cycle on `btn-theme`, listen to `matchMedia` change while on system. Rescan becomes a small menu (Refresh notes / Full rebuild) on `btn-rescan`, hidden when no notes. Drawer opens with backdrop; Esc / backdrop click closes. Empty chat shows 3 example chips that fill the input.

**Verify:**
```bash
node --check web/app.js
# Expected: no output, exit 0
```

## Task 9: app.js — answer hover bar + ⋯ menu

**Depends on:** 8
**Files:**
- Modify: `web/app.js` — replace `chipsEl` with `actionsEl(m)`: Copy, Check the code (same condition as today), ⋯ opening `feedbackMenu` (Too long, Lost me, Too basic, Wrong… → existing `wrongBox`, divider, Apply to all projects switch bound to `state.everywhere`). One generic `openMenu(anchor, items)` used by this and the rescan menu; closes on outside click / Esc.

**Verify:** `node --check web/app.js` → exit 0.

## Task 10: app.js — composer with images

**Depends on:** 8, 3
**Files:**
- Modify: `web/app.js`

**Steps:** `state.attachments = []` of `{ mediaType, data, url }`. `addFiles(files)`: refuse non-image / over 4 with toast; `prepareImage(file)` → decode with `createImageBitmap`, downscale to 1568 px long edge or re-encode when > 3.5 MB (canvas → `image/jpeg`, 0.88), else read as-is; render thumbnails with remove ×. Hook: attach button → file input; textarea `paste`; chat `dragover/dragleave/drop` with overlay. Send allowed when text or attachments; `ask(text, { images })` posts `images: [{mediaType, data}]`; clear attachments after send. `messageEl` renders user images as thumbnails; click → lightbox.

**Verify:** `node --check web/app.js` → exit 0.

## Task 11: End-to-end verification

**Depends on:** all
**Steps:**
1. `npm test` → fail 0.
2. The login-item server reloads itself on `src/` changes; confirm `./service.sh status` → running.
3. curl ask with `images:[{mediaType:"text/plain",data:"aGk="}]` → HTTP 400.
4. Drive the real page with the user's Chrome helper (`~/coding/my-attempts/tools/chrome/chrome.sh`, read-only + js) or a headless screenshot: check light and dark renders, hover bar hidden by default, menu opens, theme cycles and persists.
5. Send a real question with a pasted/attached image (via the API with a generated PNG) and confirm the answer describes it; confirm the transcript returns `images`.
6. Screenshots reviewed by a subagent (keep images out of main context), fixes applied.

**Out of scope:** committing.
