// tutor web UI: projects, worktrees, streaming chat with images, answer actions, rules, theme.

import { hydrateIcons, icon } from "./js/icons.js";
import { dataUrl, isImage, MAX_IMAGES, prepareImage } from "./js/images.js";
import { $, button, el, esc, iconButton, initTooltips, md, menuButton, toast } from "./js/ui.js";

const state = {
  projects: [],
  current: null, // project status object (for the chosen worktree)
  wt: null, // chosen worktree path, or null for the default checkout
  transcript: [],
  streaming: false,
  attachments: [], // { id, mediaType, data, loading }
};

// ---------- api ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: opts.body !== undefined || (opts.method && opts.method !== "GET") ? { "content-type": "application/json" } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

/** POSTs and reads a server-sent event stream, calling onEvent(name, data). */
async function stream(path, body, onEvent) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      let data = "";
      for (const line of raw.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data += line.slice(6);
      }
      try {
        onEvent(event, data ? JSON.parse(data) : {});
      } catch (err) {
        console.error(err);
      }
    }
  }
}

/** URL of a per-project endpoint, carrying the chosen worktree. */
function projUrl(suffix = "", id = state.current?.id) {
  return `/api/projects/${encodeURIComponent(id)}${suffix}${state.wt ? `?wt=${encodeURIComponent(state.wt)}` : ""}`;
}

function hashFor(id, wt) {
  return `#/p/${encodeURIComponent(id)}${wt ? `?wt=${encodeURIComponent(wt)}` : ""}`;
}

/** The worktree is gone: say so and fall back to the default checkout. */
function handleGoneWorktree(err) {
  if (err.status !== 410 || !state.current) return false;
  toast(err.message, 4000);
  location.hash = hashFor(state.current.id, null);
  return true;
}

// ---------- status helpers ----------
/** The repo has no checkout left on disk (deleted or moved). */
const gone = (p) => p.checkout === null;

function statusClass(p) {
  if (gone(p)) return "failed";
  const n = p.notes;
  if (n.state === "building") return "building";
  if (n.state === "failed") return "failed";
  if (!n.ready) return "";
  return n.behind || n.missingBase ? "stale" : "ready";
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// ---------- projects ----------
async function loadProjects() {
  try {
    state.projects = await api("/api/projects");
  } catch {
    return;
  }
  renderProjects();
  // The list describes each project's default checkout; refresh the current one for its own worktree.
  if (state.current && !state.streaming) {
    try {
      const s = await api(projUrl());
      const wasBuilding = state.current.notes.state === "building";
      state.current = { ...state.current, ...s };
      renderHeader();
      if (wasBuilding || s.notes.state === "building") renderBody({ messages: false });
    } catch {
      /* next tick */
    }
  }
}

// Polls call these every few seconds: they rebuild only when what they show changed,
// since a rebuild restarts animations (message rise-in, pulsing dots) and the UI blinks.
let projectsKey = null;
function renderProjects() {
  const key = JSON.stringify([state.current?.id, state.projects.map((p) => [p.id, p.name, statusClass(p), gone(p), p.root, p.checkout?.path])]);
  if (key === projectsKey) return;
  projectsKey = key;
  const nav = $("projects");
  nav.innerHTML = "";
  if (!state.projects.length) {
    nav.append(el("div", "side-empty", "No projects yet"));
    return;
  }
  for (const p of state.projects) {
    const b = el("button", `project${state.current?.id === p.id ? " active" : ""}`);
    b.type = "button";
    b.title = p.checkout?.path ?? p.root;
    b.append(el("span", `status-dot ${statusClass(p)}`), el("span", "name", esc(p.name)));
    if (gone(p)) {
      b.classList.add("gone");
      b.title = `Not found on disk: ${p.root}`;
    }
    b.onclick = () => {
      $("app").classList.remove("side-open");
      location.hash = hashFor(p.id, null);
    };
    nav.append(b);
  }
}

async function selectFromHash() {
  const m = /^#\/p\/([^?]+)(?:\?(.*))?$/.exec(location.hash);
  if (!m) {
    state.current = null;
    state.wt = null;
    render();
    return;
  }
  const id = decodeURIComponent(m[1]);
  state.wt = new URLSearchParams(m[2] || "").get("wt") || null;
  try {
    const data = await api(projUrl("/open", id), { method: "POST" });
    state.current = data;
    state.transcript = data.transcript || [];
    // An unknown worktree falls back to the default checkout: fix the address to match.
    if (state.wt && data.checkout && data.checkout.path !== state.wt) {
      state.wt = data.checkout.main ? null : data.checkout.path;
      history.replaceState(null, "", hashFor(id, state.wt));
    }
  } catch (err) {
    state.current = null;
    toast(err.message);
  }
  clearAttachments();
  render();
  if (state.current && !$("drawer").hidden) loadMemory().then(() => memTab === NOTES_TAB && loadNotesView());
  if (state.current?.notes.state === "building") pollBuild();
}

// ---------- render ----------
function render() {
  renderProjects();
  const has = Boolean(state.current);
  $("welcome").hidden = has;
  $("title-wrap").hidden = !has;
  $("btn-new").hidden = !has;
  $("composer-wrap").hidden = !has || gone(state.current);
  if (!has) {
    $("messages").hidden = $("build-card").hidden = $("banner").hidden = $("btn-rescan").hidden = true;
    return;
  }
  renderHeader();
  renderBody();
}

function renderHeader() {
  const p = state.current;
  $("project-name").textContent = p.name;
  $("project-name").title = p.checkout?.path ?? p.root;
  const n = p.notes;
  let pill = "no notes yet";
  if (gone(p)) pill = "not found on disk";
  else if (n.state === "building") pill = "reading the code…";
  else if (n.state === "failed" && !n.ready) pill = "notes failed";
  else if (n.ready) pill = n.behind ? `notes ${plural(n.behind, "commit")} behind` : "notes up to date";
  const pillEl = $("notes-pill");
  pillEl.textContent = pill;
  pillEl.className = `pill ${statusClass(p)}`;
  pillEl.title = n.builtFrom ? `Tutor's notes on this codebase, built from ${n.builtFrom}` : "Tutor's notes on this codebase";

  renderWorktree();

  const rescan = $("btn-rescan");
  rescan.hidden = !n.ready;
  rescan.disabled = n.state === "building";
  rescan.title = n.state === "building" ? "Building notes…" : "Refresh notes";

  const banner = $("banner");
  banner.innerHTML = "";
  const say = (text) => banner.append(el("span", "grow", esc(text)));
  if (n.ready && n.state === "failed") {
    say(`The last scan didn't finish${n.error ? `: ${n.error}` : "."} Answers use the older notes.`);
    banner.append(button("Refresh", "primary", () => rescan_(false)), button("Full rescan", "", () => rescan_(true)));
    banner.hidden = false;
  } else if (n.ready && n.state !== "building" && (n.missingBase || n.changedAreas?.length || n.newFiles)) {
    say(n.missingBase ? "The commit these notes were built from is gone (history rewritten)." : `Notes are ${plural(n.behind, "commit")} behind · ${describeChanges(n)}.`);
    if (!n.missingBase) banner.append(button("Refresh", "primary", () => rescan_(false)));
    banner.append(button("Full rescan", "", () => rescan_(true)));
    banner.hidden = false;
  } else if (n.ready && n.failedAreas?.length && n.state !== "building") {
    say(`Couldn't read ${plural(n.failedAreas.length, "area")} last time: ${n.failedAreas.join(", ")}.`);
    banner.append(button("Full rescan", "", () => rescan_(true)));
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function describeChanges(n) {
  const parts = [];
  if (n.changedAreas?.length) parts.push(`${plural(n.changedAreas.length, "area")} changed`);
  if (n.newFiles) parts.push(plural(n.newFiles, "new file"));
  return parts.join(", ") || "no code changes";
}

function worktreeName(w) {
  return w.branch || `detached @ ${w.head}`;
}

function renderWorktree() {
  const p = state.current;
  const btn = $("btn-wt");
  const list = p.worktrees || [];
  btn.hidden = list.length < 2 || !p.checkout;
  if (btn.hidden) return;
  btn.innerHTML = `${icon("branch")}<span class="wt-name">${esc(worktreeName(p.checkout))}</span>${icon("chevron")}`;
  btn.title = `Worktree: ${p.checkout.path}`;
}

$("btn-wt").onclick = () => {
  const p = state.current;
  if (!p?.worktrees) return;
  menuButton($("btn-wt"), () => [
    { header: "Worktrees" },
    ...p.worktrees.map((w) => ({
      icon: "branch",
      label: worktreeName(w),
      sub: w.path.split("/").slice(-4).join("/"),
      checked: w.path === p.checkout?.path,
      onClick: () => {
        if (w.path !== p.checkout?.path) location.hash = hashFor(p.id, w.main ? null : w.path);
      },
    })),
  ], { search: p.worktrees.length > 6 && "Search worktrees" });
};

let cardKey = null;
/** `messages: false` (polls) re-renders the chat only when it comes back into view. */
function renderBody({ messages = true } = {}) {
  const p = state.current;
  const n = p.notes;
  const card = $("build-card");
  if (gone(p)) {
    cardKey = null;
    card.hidden = false;
    $("messages").hidden = true;
    card.innerHTML = "";
    card.append(el("div", "hero-mark", icon("folder")), el("h2", "", "This repo isn't available"), el("p", "", `Tutor can't find a checkout of it at ${esc(p.root)}. If it moved, run <code>tutor</code> in its new place.`));
    return;
  }
  let showCard = n.state === "building" || (!n.ready && !state.transcript.length);
  if (n.state === "building" && state.transcript.length) showCard = false;
  const chatWasHidden = $("messages").hidden;
  card.hidden = !showCard;
  $("messages").hidden = showCard;
  const key = showCard ? JSON.stringify([p.id, n.state, n.error, p.build]) : null;
  if (showCard && key !== cardKey) {
    card.innerHTML = "";
    if (n.state === "building") {
      const b = p.build || { phase: "planning", done: 0, total: 0 };
      const pct = b.phase === "overview" ? 92 : b.total ? Math.round((b.done / b.total) * 85) + 5 : 3;
      const label = b.phase === "areas" ? `Reading the codebase · ${b.done} / ${plural(b.total, "area")}` : b.phase === "overview" ? "Writing the big picture…" : "Planning…";
      card.append(el("div", "hero-mark", icon("layers")), el("h2", "", "Building notes"), el("p", "", esc(label)));
      const bar = el("div", "progress");
      const fill = el("div");
      fill.style.width = `${pct}%`;
      bar.append(fill);
      card.append(bar, el("p", "small", "You can still ask questions: tutor checks the code directly until the notes are ready."));
    } else {
      const failed = n.state === "failed";
      card.append(
        el("div", "hero-mark", icon(failed ? "wrong" : "book")),
        el("h2", "", failed ? "The last scan failed" : "Let tutor read this codebase"),
        el("p", "", failed ? esc(n.error || "Something went wrong.") : "One slow pass writes short notes about how the system fits together. After that, answers take about a second. It uses your Claude subscription and can take a while on big repos."),
        button(failed ? "Try again" : "Build notes", "primary", () => rescan_(true)),
        el("p", "small", "Or just ask: until the notes exist, answers come from searching the code (slower)."),
      );
    }
  }
  cardKey = key;
  if (messages || (chatWasHidden && !showCard)) renderMessages();
}

const EXAMPLES = ["How does it all fit together?", "What are the main parts?", "Where should I start reading?"];

function renderMessages() {
  const box = $("messages");
  box.innerHTML = "";
  if (!state.transcript.length) {
    const empty = el("div", "empty-chat");
    empty.append(el("div", "hero-mark", icon("sparkle")), el("h2", "", `Ask anything about ${esc(state.current.name)}`), el("p", "", "The big picture, how things flow, why it's built this way. Screenshots welcome."));
    const ex = el("div", "examples");
    for (const q of EXAMPLES) {
      const b = el("button", "example", esc(q));
      b.type = "button";
      b.title = "Put this question in the box";
      b.onclick = () => {
        input.value = q;
        autosize();
        updateSend();
        input.focus();
      };
      ex.append(b);
    }
    empty.append(ex);
    box.append(empty);
  }
  for (const m of state.transcript) box.append(messageEl(m));
  scrollDown(false);
}

function messageEl(m) {
  const div = el("div", `msg ${m.role}${m.error ? " error" : ""}`);
  if (m.id !== undefined) div.dataset.id = m.id;
  if (m.role === "user") {
    if (m.images?.length) {
      const thumbs = el("div", "thumbs");
      for (const img of m.images) {
        const t = el("img");
        t.src = dataUrl(img);
        t.alt = "Attached image";
        t.onclick = () => openLightbox(t.src);
        t.title = "Click to enlarge";
        thumbs.append(t);
      }
      div.append(thumbs);
    }
    const bubble = el("div", "bubble");
    bubble.textContent = m.text;
    div.append(bubble);
    return div;
  }
  if (m.role === "check") div.append(checkedTag());
  div.append(el("div", "body", md(m.text)));
  if (!m.error && !m.live) div.append(actionsEl(m, div));
  return div;
}

function checkedTag() {
  const t = el("div", "tag", `${icon("searchCode")}Checked the code`);
  t.title = "Tutor searched the real code to confirm this answer";
  return t;
}

function scrollDown(smooth = true) {
  const c = $("chat");
  c.scrollTo({ top: c.scrollHeight, behavior: smooth ? "smooth" : "auto" });
}

// ---------- answer actions ----------
const FEEDBACK = [
  ["shrink", "Too long", "User found this answer too long; wants shorter answers."],
  ["help", "Lost me", "User didn't follow this answer: too complex or too much jargon; explain more simply."],
  ["deeper", "Too basic", "User found this answer too basic; wants a bit more depth."],
];

function actionsEl(m, msgDiv) {
  const row = el("div", "msg-actions");
  const copy = iconButton("copy", "Copy", async () => {
    try {
      await navigator.clipboard.writeText(m.text);
      copy.innerHTML = icon("check");
      setTimeout(() => (copy.innerHTML = icon("copy")), 1200);
    } catch {
      toast("Couldn't copy");
    }
  });
  row.append(copy);
  if (state.current?.notes.ready && m.id !== undefined) row.append(iconButton("searchCode", "Check the code", () => ask("", { recheckId: m.id })));
  const more = iconButton("more", "Feedback", () => {
    row.classList.add("open");
    menuButton(
      more,
      () => [
        { header: "Feedback on this answer" },
        ...FEEDBACK.map(([ic, label, item]) => ({ icon: ic, label, onClick: () => sendFeedback(item, "rules", m.text) })),
        { icon: "wrong", label: "Wrong…", sub: "Tell tutor what's actually true", onClick: () => wrongBox(msgDiv, m) },
      ],
      { onClose: () => row.classList.remove("open") },
    );
  });
  more.setAttribute("aria-haspopup", "menu");
  row.append(more);
  return row;
}

function wrongBox(msgDiv, m) {
  if (msgDiv.querySelector(".wrong-box")) return;
  const box = el("form", "wrong-box");
  const field = el("input");
  field.placeholder = "What's actually true?";
  field.setAttribute("aria-label", "What's actually true?");
  field.onkeydown = (e) => e.key === "Escape" && box.remove();
  box.append(field, button("Save", "primary", () => box.requestSubmit()));
  box.onsubmit = (e) => {
    e.preventDefault();
    if (!field.value.trim()) return;
    sendFeedback(`User says this answer was wrong. What's true: ${field.value.trim()}`, "facts", m.text, "project");
    box.remove();
  };
  msgDiv.append(box);
  field.focus();
}

async function sendFeedback(item, kind, answer, scope = "project") {
  toast("Saving to memory…", 20000);
  try {
    const r = await api(projUrl("/feedback"), { method: "POST", body: { item, kind, scope, answer } });
    toast(`Saved to ${r.label}`);
    if (!$("drawer").hidden) loadMemory();
  } catch (err) {
    if (!handleGoneWorktree(err)) toast(`Couldn't save: ${err.message}`, 5000);
  }
}

// ---------- asking ----------
function setStreaming(on) {
  state.streaming = on;
  const send = $("send");
  send.classList.toggle("busy", on);
  send.innerHTML = on ? '<span class="spinner"></span>' : icon("send");
  send.title = on ? "Answering…" : "Send";
  updateSend();
}

function updateSend() {
  const ready = input.value.trim() || state.attachments.some((a) => !a.loading);
  $("send").disabled = state.streaming || !ready;
}

async function ask(text, opts = {}) {
  if (state.streaming || !state.current) return;
  const pid = state.current.id;
  setStreaming(true);
  $("build-card").hidden = true;
  $("messages").hidden = false;
  document.querySelector(".empty-chat")?.remove();
  const box = $("messages");
  let live = null; // { div, body, text, role }
  let status = null;
  let readCode = false; // only tag "Checked the code" once the checker really looked

  const startLive = (role) => {
    status?.remove();
    status = null;
    const div = el("div", `msg ${role}`);
    if (role === "check" && readCode) div.append(checkedTag());
    const body = el("div", "body cursor");
    div.append(body);
    box.append(div);
    live = { div, body, text: "", role };
    scrollDown();
  };
  const finishLive = (m) => {
    if (!live) return;
    live.div.replaceWith(messageEl(m));
    live = null;
  };
  const statusLine = (text) => {
    if (!status) {
      status = el("div", "status-line");
      box.append(status);
    }
    status.innerHTML = `<span class="spinner"></span>${esc(text)}`;
    scrollDown();
  };
  const clearStatus = () => {
    status?.remove();
    status = null;
  };

  try {
    if (opts.recheckId !== undefined) statusLine("Let me double-check in the code…");
    const body = { text, recheckId: opts.recheckId };
    if (opts.images?.length) body.images = opts.images.map(({ mediaType, data }) => ({ mediaType, data }));
    await stream(projUrl("/ask", pid), body, (event, data) => {
      if (state.current?.id !== pid) return;
      switch (event) {
        case "user":
          state.transcript.push(data);
          box.append(messageEl(data));
          statusLine("Thinking…");
          break;
        case "delta":
          if (!live || live.role !== "tutor") startLive("tutor");
          live.text += data.text;
          live.body.innerHTML = md(live.text);
          scrollDown(false);
          break;
        case "answer":
          state.transcript.push(data);
          finishLive(data);
          break;
        case "checking":
          statusLine("Let me double-check in the code…");
          break;
        case "check_status":
          readCode = true;
          statusLine(`Double-checking: ${data.text}`);
          break;
        case "check_delta":
          if (!live || live.role !== "check") startLive("check");
          live.text += data.text;
          live.body.innerHTML = md(live.text);
          scrollDown(false);
          break;
        case "check_answer":
          state.transcript.push(data);
          finishLive(data);
          break;
        case "check_error":
          clearStatus();
          box.append(messageEl({ role: "check", text: data.message, error: true }));
          break;
        case "memory":
          if (data.status === "saving") toast("Saving to memory…", 20000);
          else if (data.status === "saved") toast(`Saved to ${data.label}`);
          else toast(`Couldn't save to memory: ${data.message}`, 5000);
          if (data.status === "saved" && !$("drawer").hidden) loadMemory();
          break;
        case "error":
          clearStatus();
          box.append(messageEl({ role: "tutor", text: data.message, error: true }));
          break;
        case "done":
          clearStatus();
          break;
      }
    });
  } catch (err) {
    clearStatus();
    if (!handleGoneWorktree(err)) box.append(messageEl({ role: "tutor", text: err.message, error: true }));
  } finally {
    if (live) live.body.classList.remove("cursor");
    setStreaming(false);
    if (state.current?.id === pid) input.focus();
  }
}

// ---------- notes builds ----------
async function rescan_(full) {
  try {
    state.current = { ...state.current, ...(await api(projUrl("/rescan"), { method: "POST", body: { full } })) };
    render();
    pollBuild();
  } catch (err) {
    if (!handleGoneWorktree(err)) toast(err.message, 5000);
  }
}

$("btn-rescan").onclick = () =>
  menuButton($("btn-rescan"), [
    { header: "Notes" },
    { icon: "refresh", label: "Refresh notes", sub: "Only the parts that changed", onClick: () => rescan_(false) },
    { icon: "layers", label: "Full rebuild", sub: "Re-read the whole codebase", onClick: () => rescan_(true) },
    { icon: "book", label: "View notes", sub: "What tutor knows, read-only", onClick: () => setDrawer(true, NOTES_TAB) },
  ]);

let buildTimer;
function pollBuild() {
  clearTimeout(buildTimer);
  buildTimer = setTimeout(async () => {
    if (!state.current) return;
    try {
      const s = await api(projUrl());
      const wasBuilding = state.current.notes.state === "building";
      state.current = { ...state.current, ...s };
      renderHeader();
      renderProjects();
      if (s.notes.state === "building") {
        if (!state.streaming) renderBody({ messages: false });
        pollBuild();
      } else if (wasBuilding) {
        if (!state.streaming) renderBody({ messages: false });
        toast(s.notes.state === "ready" ? "Notes are ready" : "Scan failed", 4000);
        if (!$("drawer").hidden && memTab === NOTES_TAB) loadNotesView();
      }
    } catch {
      pollBuild();
    }
  }, 1500);
}

// ---------- rules & memory drawer ----------
const memBase = {}; // text each box had when loaded, so a stale save is refused
const MEM = [
  ["mem-project-rules", "project", "rules"],
  ["mem-project-facts", "project", "facts"],
  ["mem-global-rules", "global", "rules"],
];
const MEM_HINTS = {
  "mem-project-rules": "How tutor should talk and explain in this project. One point per line, max 30 lines.",
  "mem-project-facts": "Things that are true about this codebase. Tutor trusts these over its notes. Max 40 lines.",
  "mem-global-rules": "How tutor should talk in every project. Project rules win when they clash. Max 30 lines.",
};
const NOTES_TAB = "notes-view";
let memTab = "mem-project-rules";

function showMemTab(id) {
  memTab = id;
  for (const t of document.querySelectorAll(".tab")) t.setAttribute("aria-selected", String(t.dataset.mem === id));
  for (const [mid] of MEM) $(mid).hidden = mid !== id;
  const notes = id === NOTES_TAB;
  $(NOTES_TAB).hidden = !notes;
  $("mem-save").hidden = notes;
  if (notes) {
    $("mem-hint").textContent = state.current
      ? "What tutor has learned about this codebase. Read-only: refreshing the notes rewrites them. To correct something, add it to Project facts."
      : "Open a project to see its notes.";
    loadNotesView();
    return;
  }
  $("mem-hint").textContent = $(id).disabled ? "Open a project to edit its rules and facts." : MEM_HINTS[id];
  $(id).focus();
}

function markDirty() {
  for (const [id] of MEM) document.querySelector(`.tab[data-mem="${id}"]`).classList.toggle("dirty", $(id).value !== (memBase[id] ?? ""));
}

/** Notes are short lines with "Label:" section lines and "- " bullets: make the labels stand out. */
const noteMd = (text) => md(text.replace(/^([A-Z][A-Za-z ]{0,30}):[ \t]*$/gm, "\n**$1**\n"));

function noteBlock(title, slug, text, open) {
  const d = el("details", "note");
  d.open = open;
  const s = el("summary", "", esc(title));
  if (slug) s.append(el("span", "slug", esc(slug)));
  d.append(s, el("div", "body", noteMd(text)));
  return d;
}

let notesLoad = 0; // only the latest load may fill the view
async function loadNotesView() {
  const box = $(NOTES_TAB);
  const mine = ++notesLoad;
  box.replaceChildren();
  if (!state.current) return;
  try {
    const { overview, areas } = await api(projUrl("/notes"));
    if (mine !== notesLoad) return;
    if (!overview && !areas.length) {
      box.append(el("p", "empty", "No notes yet. Build them from the refresh button in the top bar."));
      return;
    }
    if (overview) box.append(noteBlock("Overview", "", overview, true));
    for (const a of areas) box.append(noteBlock(a.title, a.slug, a.text, false));
  } catch (err) {
    if (mine === notesLoad) box.append(el("p", "empty", esc(err.message)));
  }
}
for (const t of document.querySelectorAll(".tab")) t.onclick = () => showMemTab(t.dataset.mem);
for (const [id] of MEM) $(id).addEventListener("input", markDirty);

async function loadMemory() {
  $("mem-status").textContent = "";
  for (const [id, scope, file] of MEM) {
    const ta = $(id);
    if (scope === "project" && !state.current) {
      ta.value = "";
      ta.disabled = true;
      continue;
    }
    ta.disabled = false;
    const q = new URLSearchParams({ scope, file, ...(state.current ? { project: state.current.id } : {}) });
    try {
      ta.value = memBase[id] = (await api(`/api/rules?${q}`)).text;
    } catch (err) {
      $("mem-status").textContent = err.message;
    }
  }  markDirty();
}

async function saveMemory() {
  $("mem-status").textContent = "Saving…";
  try {
    for (const [id, scope, file] of MEM) {
      if (scope === "project" && !state.current) continue;
      const q = new URLSearchParams({ scope, file, ...(state.current ? { project: state.current.id } : {}) });
      if ($(id).value === memBase[id]) continue;
      $(id).value = memBase[id] = (await api(`/api/rules?${q}`, { method: "PUT", body: { text: $(id).value, base: memBase[id] } })).text;
    }
    $("mem-status").textContent = "Saved";
    markDirty();
  } catch (err) {
    $("mem-status").textContent = err.message;
  }
}

function setDrawer(open, tab = memTab) {
  $("drawer").hidden = $("drawer-backdrop").hidden = !open;
  $("btn-rules").classList.toggle("on", open);
  if (open) loadMemory().then(() => showMemTab(state.current ? tab : "mem-global-rules"));
}

// ---------- theme ----------
const THEMES = { system: ["monitor", "System"], light: ["sun", "Light"], dark: ["moon", "Dark"] };
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
let themePref = localStorage.getItem("tutorTheme") || "system";

function applyTheme() {
  const dark = themePref === "dark" || (themePref === "system" && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const [ic, label] = THEMES[themePref] ?? THEMES.system;
  const b = $("btn-theme");
  b.innerHTML = icon(ic);
  b.title = `Theme: ${label} (click to change)`;
  b.setAttribute("aria-label", b.title);
}
darkQuery.addEventListener("change", () => themePref === "system" && applyTheme());
$("btn-theme").onclick = () => {
  const order = Object.keys(THEMES);
  themePref = order[(order.indexOf(themePref) + 1) % order.length];
  localStorage.setItem("tutorTheme", themePref);
  applyTheme();
  toast(`Theme: ${THEMES[themePref][1]}`, 1400);
};

// ---------- images: attach, paste, drop ----------
let nextAttachment = 1;

function addFiles(files) {
  if (!state.current) return;
  let refusedType = false;
  for (const file of files) {
    if (!isImage(file)) {
      refusedType = true;
      continue;
    }
    if (state.attachments.length >= MAX_IMAGES) {
      toast(`Up to ${MAX_IMAGES} images per message`);
      break;
    }
    const item = { id: nextAttachment++, loading: true };
    state.attachments.push(item);
    prepareImage(file)
      .then((img) => Object.assign(item, img, { loading: false }))
      .catch((err) => {
        state.attachments = state.attachments.filter((a) => a !== item);
        toast(`Couldn't use that image: ${err.message}`, 4000);
      })
      .finally(renderAttachments);
  }
  if (refusedType) toast("Only PNG, JPEG, GIF or WebP images can be attached", 3500);
  renderAttachments();
}

function renderAttachments() {
  const box = $("attachments");
  box.innerHTML = "";
  box.hidden = !state.attachments.length;
  for (const a of state.attachments) {
    const t = el("div", `attachment${a.loading ? " loading" : ""}`);
    if (!a.loading) {
      const img = el("img");
      img.src = dataUrl(a);
      img.alt = "Attached image";
      img.onclick = () => openLightbox(img.src);
      img.title = "Click to enlarge";
      t.append(img);
    }
    t.append(
      iconButton("x", "Remove image", () => {
        state.attachments = state.attachments.filter((x) => x !== a);
        renderAttachments();
        input.focus();
      }, "remove"),
    );
    box.append(t);
  }
  updateSend();
}

function clearAttachments() {
  state.attachments = [];
  renderAttachments();
}

$("btn-attach").onclick = () => $("file").click();
$("file").onchange = (e) => {
  addFiles([...e.target.files]);
  e.target.value = "";
};

const input = $("input");
input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
const main = document.querySelector(".main");
main.addEventListener("dragenter", (e) => {
  if (!hasFiles(e) || !state.current) return;
  e.preventDefault();
  dragDepth++;
  $("drop-overlay").hidden = false;
});
main.addEventListener("dragover", (e) => {
  if (hasFiles(e) && state.current) e.preventDefault();
});
main.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    $("drop-overlay").hidden = true;
  }
});
main.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("drop-overlay").hidden = true;
  addFiles([...e.dataTransfer.files]);
});

function openLightbox(src) {
  $("lightbox-img").src = src;
  $("lightbox").hidden = false;
}
$("lightbox").onclick = () => ($("lightbox").hidden = true);

// ---------- composer ----------
function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 220) + "px";
}
input.addEventListener("input", () => {
  autosize();
  updateSend();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  if (state.streaming) return;
  if (state.attachments.some((a) => a.loading)) {
    toast("Still preparing the images…");
    return;
  }
  const text = input.value.trim();
  const images = state.attachments.slice();
  if (!text && !images.length) return;
  input.value = "";
  autosize();
  clearAttachments();
  ask(text, { images });
});

// ---------- top bar, sidebar, keys ----------
$("btn-new").onclick = async () => {
  if (!state.current || state.streaming) return;
  try {
    await api(projUrl("/reset"), { method: "POST" });
  } catch (err) {
    if (!handleGoneWorktree(err)) toast(err.message, 4000);
    return;
  }
  state.transcript = [];
  clearAttachments();
  renderBody();
  input.focus();
};
$("btn-rules").onclick = () => setDrawer($("drawer").hidden);
$("drawer-close").onclick = () => setDrawer(false);
$("drawer-backdrop").onclick = () => setDrawer(false);
$("mem-save").onclick = saveMemory;
$("btn-side").onclick = () => $("app").classList.toggle("side-open");
$("side-scrim").onclick = () => $("app").classList.remove("side-open");
$("chat").addEventListener("scroll", () => document.querySelector(".topbar").classList.toggle("scrolled", $("chat").scrollTop > 4), { passive: true });
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "s" && !$("drawer").hidden) {
    e.preventDefault();
    saveMemory();
    return;
  }
  if (e.key !== "Escape" || document.querySelector(".menu")) return;
  if (!$("lightbox").hidden) $("lightbox").hidden = true;
  else if (!$("drawer").hidden) setDrawer(false);
});
window.addEventListener("hashchange", selectFromHash);

// ---------- start ----------
hydrateIcons();
initTooltips();
applyTheme();
setStreaming(false);

await loadProjects();
await selectFromHash();
setInterval(loadProjects, 5000);
