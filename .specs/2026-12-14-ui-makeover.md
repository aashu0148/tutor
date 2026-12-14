# Spec: tutor web app makeover + asking about images

Status: Approved (autonomous mode) · Date: 2026-12-14 · Research: N/A (no outside research needed: internal UI work; the one external fact, that the `claude` CLI accepts images over stream-json, was tested directly, see Design Decisions D1)

## TL;DR
- The web app gets a calm, roomy, modern redesign with clean line icons and a Light / Dark / System theme switch.
- Feedback chips are no longer always visible: they move into a hover bar with a ⋯ menu under each answer.
- You can attach images (picker, paste, drag and drop) and ask about them; the quick answer and the code check both see them.
- All existing features stay: projects list, notes status and rescans, build card, rules drawer, streaming answers, "Check the code".
- No new dependencies and no build step: still plain HTML, CSS and JS served by the same server.

**Reading of the request:** *What:* a visual and UX overhaul of the web app, a safer home for the feedback actions, a theme switch, and image input. *Why:* the chips get clicked by accident, the UI feels cramped and plain, and the user wants to ask about screenshots. *Where:* `web/` (all three files), plus the image path through `src/server.ts`, `src/session.ts`, `src/claude.ts` and a line in `src/prompts.ts`. *Who:* the single local user of tutor.

## Problem
Every answer shows six chips (Too long, Lost me, Too basic, Wrong…, Check the code, everywhere) in plain view, so they're easy to hit by mistake, and each click writes to memory. The UI is functional but tight and unstyled-looking. There is no way to show tutor a screenshot of the app or an error and ask about it.

## Goals
1. Feedback can't be triggered by a stray click: it takes a hover plus opening a menu.
2. A clean, spacious, modern look in both light and dark, following the Mac's setting by default.
3. Clear icons on every action, with tooltips and keyboard access.
4. Attach up to 4 images per message by picker, paste or drag and drop; tutor answers about them.
5. Nothing that works today stops working.

## Non-goals
- Saving chats or images to disk (chats already live only in server memory; images follow the same rule).
- Non-image files (PDFs, text files).
- Multiple chats per project, chat history list, or search.
- Mobile layout beyond "doesn't break" on a narrow window.
- A build step, framework or icon font.

## Design

### Layout (calm minimal)
- **Sidebar (left, 260 px, collapsible on narrow screens):** brand, "Projects" list with a status dot per project, hint to add a repo with `tutor`.
- **Top bar:** project name and notes status pill on the left; icon buttons on the right: New chat, Rescan (menu: refresh / full rebuild, only when notes exist), Rules & memory, Theme (cycles System → Light → Dark, icon shows the current one).
- **Chat:** centred reading column (max ~760 px), generous line height and spacing. User messages are soft rounded bubbles on the right; tutor answers are plain text on the left (no bubble). The "Checked the code" tag stays as a small labelled badge with an icon.
- **Composer:** rounded card floating at the bottom of the column: attach (paperclip) button, auto-growing textarea, image thumbnails row above the text when images are attached (each with a remove ×), send button (arrow) that turns into a spinner while answering. Enter sends, Shift+Enter is a new line. Hint text under it: "Enter to send · Shift+Enter for a new line · paste or drop images".
- **Empty states:** welcome (no project), build card (no notes yet / building with progress), empty chat with 3 example question chips that fill the input (not send).
- **Rules drawer:** slides in from the right over a dimmed backdrop; same three text boxes and Save; Esc and backdrop click close it.
- **Toasts:** bottom-centre pill.

### Answer actions (hover bar + ⋯ menu)
- Under each finished tutor/check answer, an action row that is invisible until the answer is hovered or focused (always visible at low opacity on touch devices).
- Icons: **Copy** (copies the answer text, brief "Copied" toast), **Check the code** (same as today's chip: only when notes are ready and the answer has an id), **⋯ Feedback** menu.
- Feedback menu items: Too long, Lost me, Too basic, Wrong… (opens the existing "What's actually true?" input inline under the answer), then a divider and an **Apply to all projects** switch (replaces the old "everywhere" chip; same `state.everywhere`, still remembered for the page session). Click outside or Esc closes the menu. Same memory calls as today.

### Theme
- `data-theme` attribute on `<html>`: `light` or `dark`. Preference stored in `localStorage` as `system|light|dark`, default `system`, which follows `prefers-color-scheme` and updates live when the Mac switches.
- A tiny inline script in `<head>` sets the attribute before first paint to avoid a flash.
- All colours come from CSS custom properties defined per theme.

### Icons
- Inline SVG line icons (24×24 viewBox, 1.75 stroke, `currentColor`) kept in one `ICONS` map in `app.js`, plus the few static ones in `index.html`. Every icon button has `aria-label` and a `title` tooltip.

### Images: browser
- Sources: paperclip picker (`accept="image/png,image/jpeg,image/gif,image/webp"`, multiple), paste into the textarea (`clipboardData` image items), drag and drop onto the chat area (drop overlay shown while dragging).
- Limit: 4 images per message; extras are refused with a toast. Non-image files are refused with a toast.
- Before sending, each image is decoded and, if its long edge is over 1568 px or the file is over 3.5 MB, redrawn on a canvas to fit 1568 px and exported as JPEG (quality 0.88); otherwise sent as-is. Result: a `{ mediaType, data }` pair (base64 without the `data:` prefix).
- A message may be images only (no text); then the text sent is empty and the server supplies a default question.
- Sent images show as thumbnails in the user's bubble; clicking one opens a full-size lightbox (Esc / click closes).

### Images: server and session
- `POST /api/projects/:id/ask` body gains `images?: { mediaType: string; data: string }[]`. Validation: at most 4, `mediaType` one of the four allowed types, `data` base64 only, total body under 25 MB (this route only; every other route keeps the 1 MB limit).
- `Message` gains `images?: { mediaType: string; data: string }[]` on user messages, so the transcript (and a page reload) shows them.
- When a message has images and no text, the question text becomes "What can you tell me about this image?" (plural when several).
- `ClaudeProc.send(text, images?)` writes content as an array of blocks: one `image` block per image (`source: { type: "base64", media_type, data }`) then the `text` block. With no images it sends plain text as today.
- **Quick answer:** the chat turn includes the images. The chat process keeps them in its own conversation, so follow-ups can refer back to them.
- **Code check:** `check()` receives the question's images and sends them with the check prompt. "Check the code" on an older answer re-sends the images of the user message it answered.
- **Recap after notes rebuild:** text only; a message that had images is noted as "(with N image(s))" in the recap.

### Prompts
- Chat and check system prompts gain one line: "The user may attach images (screenshots of the app, errors, diagrams). Look at them closely and answer about what they show." No other prompt change.

## Design Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Send images to `claude` as base64 `image` content blocks in the existing stream-json user message | Tested: a 40×40 red PNG sent this way to `claude -p --input-format stream-json` returned "Red" (`success`, not error). No temp files, no CLI flag changes. |
| D2 | Downscale in the browser (1568 px long edge, JPEG 0.88 when needed) | Keeps requests small and fast; 1568 px is where Claude's vision already caps useful detail. Server stays simple. |
| D3 | Raise the body limit to 25 MB for the ask route only | 4 images even at full 3.5 MB base64 fit; other routes keep the 1 MB guard. |
| D4 | Images live in the in-memory transcript only | Matches how chats already work (`Session.transcript`, never written to disk). |
| D5 | Plain CSS custom properties + inline SVG icons, no libraries | Project has no build step and no front-end deps; keeps it that way. |
| D6 | System font stack (SF Pro on Mac), no web font | Local app, no network fetches, looks native and modern. |
| D7 | Theme stored in `localStorage`, applied by an inline head script | No flash of the wrong theme; per-browser preference is enough for a local tool. |
| D8 | Keep the vanilla-JS single `app.js`, but split out clear sections (icons, menus, composer/images, theme) | File is 586 lines today and will grow; sections keep it readable without adding a bundler. If it passes ~900 lines, split into ES modules (the page already loads it as `type="module"`). |

## Autonomous Decisions

High-stakes first (these change a public contract or narrow the request):
- [x] Ask API shape — **Autonomous:** add optional `images` array to the existing ask body rather than a separate upload endpoint — smallest change, one request per question; rung 5 (product judgement), rung 2 (existing JSON-body routes).
- [x] Request size limit — **Autonomous:** 25 MB on the ask route only — needed for images, keeps the guard elsewhere; rung 5.
- [x] Scope cut: images only, no PDFs/text files — **Autonomous:** user asked for images; rung 1.
- [x] Scope cut: no persistence of images or chats — **Autonomous:** matches existing behaviour; rung 2.

- [x] Worktree picker (added mid-build, requested by the parallel worktree-support work) — **Autonomous:** a branch button + menu next to the project name, shown only with 2+ worktrees; every per-project call carries `?wt=`; a gone worktree (410) falls back to the default checkout; a repo with no checkout shows "This repo isn't available" — follows that work's API contract; rung 1 (requested) + rung 5.

Ordinary:
- [x] Max images per message — **Autonomous:** 4 — enough for a before/after or a few screens, keeps requests bounded; rung 5.
- [x] Image-only messages — **Autonomous:** allowed, with a default question — pasting a screenshot and pressing Enter is the natural move; rung 5.
- [x] Drag and drop — **Autonomous:** included — cheap, and expected wherever paste works; rung 4 (common in chat apps).
- [x] Does the code check see images — **Autonomous:** yes, including re-checks — the user asked for both paths; rung 1.
- [x] Copy button on answers — **Autonomous:** added to the hover bar — standard chat action, harmless; rung 4.
- [x] Example questions on the empty chat — **Autonomous:** 3 generic ones that fill (not send) the input — helps a blank start without accidental sends; rung 5.
- [x] Where "Apply to all projects" lives — **Autonomous:** inside the feedback menu as a switch — keeps it next to what it changes; rung 5.

## Open Questions (resolved)
- [x] Where should the answer actions go? — **Answer (user):** hover bar with Copy, Check the code and a ⋯ menu holding all feedback plus an "apply to all projects" switch.
- [x] What look? — **Answer (user):** calm minimal: neutral greys, one accent, centred reading column, lots of space, floating rounded composer, line icons.
- [x] Theme options? — **Answer (user):** Light / Dark / System, starting on System, remembering the pick.

## Acceptance criteria
1. Opening a project shows no feedback controls under answers until one is hovered; hovering shows Copy, Check the code (when notes are ready) and ⋯; ⋯ opens a menu with Too long, Lost me, Too basic, Wrong…, and an Apply to all projects switch. Choosing Too long shows the "Saving to memory…" then "Saved to …" toasts as before.
2. Clicking outside the open menu or pressing Esc closes it without saving anything.
3. The theme button cycles System → Light → Dark; the choice survives a page reload; on System, switching macOS appearance changes the app live; there is no light flash on reload in dark mode.
4. Pasting a screenshot into the textarea shows a thumbnail with a remove ×; sending it with "what's wrong here?" gives an answer that refers to what the image shows; the user bubble shows the thumbnail; clicking it opens a lightbox.
5. Sending an image with no text gets an answer about the image.
6. Attaching a 5th image shows a toast and doesn't add it; dropping a `.txt` file shows a toast and doesn't add it.
7. A 4000×3000 screenshot is sent downscaled (request body well under 25 MB) and the answer still works.
8. When a check runs for a question with an image, the check request includes the image (verified in a server-side unit test of the message content built for `claude`).
9. Reloading the page keeps the chat, including image thumbnails, while the server keeps running.
10. Every existing flow still works: project switching, build notes card and progress, rescan / full rebuild, rules drawer load and save (including the stale-save refusal), New chat, streaming answers and the "Checked the code" badge.
11. `npm test` passes, including new tests for the ask-body image validation and the content blocks `ClaudeProc` sends.

## Changelog
- 2026-12-14: Added the worktree picker to the UI scope (see Autonomous Decisions).
- 2026-12-14: Spec written and self-approved in autonomous mode. Three look-and-feel questions were answered by the user before autonomous mode was turned on.
