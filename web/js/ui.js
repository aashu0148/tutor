// Small DOM helpers shared by the app: elements, markdown, toasts, popover menus.

import { icon } from "./icons.js";

export const $ = (id) => document.getElementById(id);

export function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function iconButton(name, label, onclick, cls = "icon-btn") {
  const b = el("button", cls, icon(name));
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.onclick = onclick;
  return b;
}

export function button(label, cls, onclick) {
  const b = el("button", `btn ${cls}`, esc(label));
  b.type = "button";
  b.onclick = onclick;
  return b;
}

// ---------- markdown (tiny, escape-first) ----------
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
}

export function md(text) {
  const out = [];
  text.split(/```/).forEach((block, i) => {
    if (i % 2 === 1) {
      out.push(`<pre><code>${esc(block.replace(/^[a-z0-9]*\n/i, ""))}</code></pre>`);
      return;
    }
    for (const para of block.split(/\n{2,}/)) {
      const lines = para.split("\n").filter((l) => l.trim());
      if (!lines.length) continue;
      if (lines.every((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l))) {
        out.push(`<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*([-*•]|\d+[.)])\s+/, ""))}</li>`).join("")}</ul>`);
      } else {
        out.push(`<p>${lines.map(inline).join("<br>")}</p>`);
      }
    }
  });
  return out.join("");
}

// ---------- toast ----------
let toastTimer;
export function toast(text, ms = 2600) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- tooltips ----------
/**
 * Quick tooltips for anything with a title: the title moves to data-tip (so the
 * slow native one never shows) and a styled bubble appears on hover or keyboard focus.
 */
export function initTooltips() {
  const tip = el("div", "tip");
  tip.setAttribute("role", "tooltip");
  let timer;
  let current = null;
  const target = (e) => {
    const t = e.target.closest?.("[title], [data-tip]");
    if (t?.title) {
      t.dataset.tip = t.title;
      t.removeAttribute("title");
    }
    return t;
  };
  const hide = () => {
    clearTimeout(timer);
    current = null;
    tip.remove();
  };
  const show = (t) => {
    if (!t.isConnected || !t.dataset.tip) return;
    tip.textContent = t.dataset.tip;
    document.body.append(tip);
    const a = t.getBoundingClientRect();
    const r = tip.getBoundingClientRect();
    let top = a.bottom + 8;
    if (top + r.height > innerHeight - 6) top = a.top - r.height - 8;
    const left = Math.min(Math.max(6, a.left + a.width / 2 - r.width / 2), innerWidth - r.width - 6);
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
  };
  const enter = (e, delay) => {
    const t = target(e);
    if (t === current) return;
    hide();
    if (!t) return;
    current = t;
    timer = setTimeout(() => show(t), delay);
  };
  document.addEventListener("mouseover", (e) => enter(e, 350));
  document.addEventListener("focusin", (e) => e.target.matches(":focus-visible") && enter(e, 0));
  document.addEventListener("mouseout", (e) => current && !current.contains(e.relatedTarget) && hide());
  document.addEventListener("focusout", hide);
  document.addEventListener("mousedown", hide, true);
  // Only a scroll that moves the hovered element hides it (the chat scrolls on its own while answers stream).
  document.addEventListener("scroll", (e) => current && (e.target === document || e.target.contains?.(current)) && hide(), true);
}

// ---------- popover menu ----------
let closeOpenMenu = null;

/**
 * Opens a menu under `anchor`. items: "sep", { header }, or
 * { icon, label, sub?, checked?, toggle?: boolean, onClick, keepOpen? }.
 * Long menus scroll; `search` adds a filter box (label + sub) on top.
 * Closes on outside click, Esc, scroll or resize.
 */
export function openMenu(anchor, items, { onClose, search } = {}) {
  closeOpenMenu?.();
  const menu = el("div", "menu");
  menu.setAttribute("role", "menu");
  const list = el("div", "menu-list");
  let input = null;
  if (search) {
    input = el("input", "menu-search");
    input.type = "search";
    input.placeholder = typeof search === "string" ? search : "Search";
    input.setAttribute("aria-label", input.placeholder);
    menu.append(input);
  }
  menu.append(list);
  const empty = el("div", "menu-empty", "No matches");
  empty.hidden = true;
  for (const it of items) {
    if (it === "sep") {
      list.append(el("div", "menu-sep"));
      continue;
    }
    if (it.header) {
      list.append(el("div", "menu-label", esc(it.header)));
      continue;
    }
    const b = el("button", "menu-item");
    b.type = "button";
    b.setAttribute("role", it.toggle !== undefined ? "menuitemcheckbox" : "menuitem");
    b.innerHTML = `${icon(it.icon)}<span>${esc(it.label)}${it.sub ? `<span class="sub">${esc(it.sub)}</span>` : ""}</span>`;
    if (it.checked) {
      b.classList.add("is-checked");
      b.insertAdjacentHTML("beforeend", `<span style="margin-left:auto;color:var(--accent-ink)">${icon("check")}</span>`);
    }
    if (it.toggle !== undefined) {
      const sw = el("span", `switch${it.toggle ? " on" : ""}`);
      b.setAttribute("aria-checked", String(it.toggle));
      b.append(sw);
    }
    b.onclick = (e) => {
      e.stopPropagation();
      const r = it.onClick?.();
      if (it.toggle !== undefined) {
        const on = typeof r === "boolean" ? r : !b.querySelector(".switch").classList.contains("on");
        b.querySelector(".switch").classList.toggle("on", on);
        b.setAttribute("aria-checked", String(on));
      }
      if (!it.keepOpen) close();
    };
    b.dataset.find = `${it.label} ${it.sub || ""}`.toLowerCase();
    list.append(b);
  }
  list.append(empty);
  document.body.append(menu);

  // Below the anchor, or above it when there is more room there; scrolls past that height.
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const below = innerHeight - a.bottom - 14;
  const above = a.top - 14;
  if (m.height > below && above > below) {
    menu.style.bottom = `${innerHeight - a.top + 6}px`;
    menu.style.maxHeight = `${above}px`;
  } else {
    menu.style.top = `${a.bottom + 6}px`;
    menu.style.maxHeight = `${below}px`;
  }
  let left = a.left;
  if (left + m.width > innerWidth - 8) left = Math.max(8, a.right - m.width);
  menu.style.left = `${left}px`;
  if (search) menu.style.width = `${m.width}px`; // keep the width steady while filtering
  anchor.setAttribute("aria-expanded", "true");
  const visible = () => [...list.querySelectorAll(".menu-item:not([hidden])")];
  if (input) {
    input.oninput = () => {
      const q = input.value.trim().toLowerCase();
      for (const b of list.querySelectorAll(".menu-item")) b.hidden = !!q && !b.dataset.find.includes(q);
      for (const h of list.querySelectorAll(".menu-label, .menu-sep")) h.hidden = !!q;
      empty.hidden = visible().length > 0;
      list.scrollTop = 0;
    };
    input.focus({ preventScroll: true });
  } else {
    list.querySelector(".menu-item")?.focus({ preventScroll: true });
  }
  list.querySelector(".menu-item.is-checked")?.scrollIntoView({ block: "nearest" });

  const onDown = (e) => {
    if (!menu.contains(e.target) && !anchor.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation(); // Esc closes only the menu, not the drawer or lightbox behind it
      close();
      anchor.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = visible();
      const i = all.indexOf(document.activeElement);
      if (input && e.key === "ArrowUp" && i <= 0) return input.focus();
      if (i === -1) return all[e.key === "ArrowDown" ? 0 : all.length - 1]?.focus();
      all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
    } else if (e.key === "Enter" && input && document.activeElement === input) {
      e.preventDefault();
      visible()[0]?.click();
    }
  };
  const onScroll = (e) => {
    if (!menu.contains(e.target)) close();
  };
  function close() {
    if (!menu.isConnected) return;
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("scroll", onScroll, true);
    removeEventListener("resize", close);
    closeOpenMenu = null;
    onClose?.();
  }
  document.addEventListener("mousedown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("scroll", onScroll, true);
  addEventListener("resize", close);
  closeOpenMenu = close;
  return close;
}

/** Toggle behaviour for a menu button: a second click closes it. */
export function menuButton(btn, items, opts) {
  if (btn.getAttribute("aria-expanded") === "true") {
    closeOpenMenu?.();
    return;
  }
  openMenu(btn, typeof items === "function" ? items() : items, opts);
}
