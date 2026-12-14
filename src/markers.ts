/**
 * The chat model asks for things by ending its reply with markers:
 *   [[check: what to verify in the code]]
 *   [[remember: project|global; rule|fact; short text]]
 * The user must never see them, even half-streamed. This filter passes plain
 * text through as it arrives and swallows markers.
 */

export type Marker =
  | { type: "check"; text: string }
  | { type: "remember"; scope: "project" | "global"; kind: "rule" | "fact"; text: string };

const MAX_MARKER = 600;

export function parseMarker(body: string): Marker | null {
  const m = /^\s*(check|remember)\s*:\s*([\s\S]*)$/i.exec(body);
  if (!m) return null;
  const rest = m[2].trim();
  if (m[1].toLowerCase() === "check") return { type: "check", text: rest };
  const parts = rest.split(";").map((p) => p.trim());
  let scope: "project" | "global" = "project";
  let kind: "rule" | "fact" = "rule";
  const text: string[] = [];
  for (const p of parts) {
    const l = p.toLowerCase();
    if (text.length === 0 && (l === "project" || l === "global")) scope = l;
    else if (text.length === 0 && (l === "rule" || l === "fact")) kind = l;
    else text.push(p);
  }
  const joined = text.join("; ").trim();
  return joined ? { type: "remember", scope, kind, text: joined } : null;
}

export class MarkerFilter {
  markers: Marker[] = [];
  private held = "";

  /** Feed a chunk; returns the text that is safe to show now. */
  push(chunk: string): string {
    let s = this.held + chunk;
    this.held = "";
    let out = "";
    while (s.length) {
      const open = s.indexOf("[[");
      if (open === -1) {
        // Keep a trailing "[" back: it may be the start of a marker.
        if (s.endsWith("[")) {
          out += s.slice(0, -1);
          this.held = "[";
        } else {
          out += s;
        }
        return out;
      }
      out += s.slice(0, open);
      const close = s.indexOf("]]", open + 2);
      if (close === -1) {
        if (s.length - open > MAX_MARKER) {
          // Not a marker after all: release it as text.
          out += s.slice(open, open + 2);
          s = s.slice(open + 2);
          continue;
        }
        this.held = s.slice(open);
        return out;
      }
      const body = s.slice(open + 2, close);
      const marker = parseMarker(body);
      if (marker) this.markers.push(marker);
      else out += s.slice(open, close + 2);
      s = s.slice(close + 2);
    }
    return out;
  }

  /** Call when the stream ends; returns anything still held back. */
  end(): string {
    const rest = this.held;
    this.held = "";
    // A marker cut off by the end of the stream is still a marker: never show it.
    const word = /^\[\[\s*([a-z]*)/i.exec(rest)?.[1].toLowerCase();
    const looksLikeMarker =
      word !== undefined &&
      (word ? ["check", "remember"].some((name) => word.startsWith(name) || name.startsWith(word)) : rest.trim() === "[[");
    if (looksLikeMarker) {
      const marker = parseMarker(rest.slice(2).replace(/\]$/, ""));
      if (marker) this.markers.push(marker);
      return "";
    }
    return rest;
  }
}

/** Removes markers from a finished text. */
export function stripMarkers(text: string): { text: string; markers: Marker[] } {
  const f = new MarkerFilter();
  const out = f.push(text) + f.end();
  return { text: out.trim(), markers: f.markers };
}
