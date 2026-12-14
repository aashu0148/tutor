import { join } from "node:path";
import { runOnce } from "./claude.ts";
import { memoryCompressPrompt, memoryUpdatePrompt, type MemoryBlock } from "./prompts.ts";
import { tutorDirOf, type Project } from "./registry.ts";
import { readText, tutorHome, writeAtomic } from "./util.ts";

/**
 * Small memory files written for the model, not for people:
 *   ~/.tutor/rules.md        how to explain things, everywhere
 *   <tutor dir>/rules.md     how to explain things in this project (shared by its worktrees)
 *   <tutor dir>/facts.md     facts the user taught about this project
 * Every update rewrites the whole file through the model so similar lines
 * merge instead of piling up, and a hard line cap keeps prompts small.
 */

export type MemoryScope = "global" | "project";
export type MemoryKind = "rules" | "facts";

export const CAPS: Record<MemoryKind, number> = { rules: 30, facts: 40 };
const MAX_WORDS = 25;
const UPDATE_TIMEOUT = 90_000;

export function memoryFile(scope: MemoryScope, kind: MemoryKind, p?: Project): string {
  if (scope === "global") return join(tutorHome(), "rules.md"); // global memory is rules only
  if (!p) throw new Error("project required");
  return join(tutorDirOf(p), `${kind}.md`);
}

export function readMemory(scope: MemoryScope, kind: MemoryKind, p?: Project): string {
  return readText(memoryFile(scope, kind, p)).trim();
}

export function memoryBlock(p: Project): MemoryBlock {
  return {
    globalRules: readMemory("global", "rules"),
    projectRules: readMemory("project", "rules", p),
    facts: readMemory("project", "facts", p),
  };
}

/** Normalizes model output to "- " lines and drops fences/blank lines. */
export function normalizeMemory(text: string): string[] {
  return text
    .replace(/```[a-z]*\n?/gi, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && l !== "(empty)" && !l.startsWith("#") && !/^<\/?file>$/.test(l))
    .map((l) => `- ${l.replace(/^([-*•]|\d+[.)])\s*/, "")}`);
}

export function overCap(lines: string[], cap: number): boolean {
  return lines.length > cap || lines.some((l) => l.split(/\s+/).length > MAX_WORDS + 3);
}

const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(key, next);
  return next;
}

export class MemoryConflictError extends Error {}

export interface MemoryChange {
  scope: MemoryScope;
  projectId: string;
  label: string;
  text: string;
}

const listeners: ((c: MemoryChange) => void)[] = [];

/** Every memory write (AI update or hand edit) is announced here, once. */
export function onMemoryChange(fn: (c: MemoryChange) => void): void {
  listeners.push(fn);
}

function labelOf(scope: MemoryScope, kind: MemoryKind): string {
  return scope === "global" ? "global rules" : kind === "rules" ? "project rules" : "project facts";
}

function commit(file: string, lines: string[], change: Omit<MemoryChange, "text">): string {
  const text = lines.length ? lines.join("\n") + "\n" : "";
  writeAtomic(file, text);
  for (const fn of listeners) fn({ ...change, text });
  return text;
}

/**
 * Saves a hand-edited file from the Rules drawer. `base` is the text the
 * drawer loaded; if the file changed since (e.g. an AI update landed), the
 * save is refused instead of silently overwriting it.
 */
export function writeMemory(scope: MemoryScope, kind: MemoryKind, text: string, p: Project | undefined, base: string): Promise<string> {
  const file = memoryFile(scope, kind, p);
  const cap = CAPS[scope === "global" ? "rules" : kind];
  return serialize(file, async () => {
    if (readText(file).trim() !== base.trim()) throw new MemoryConflictError("Changed since you opened it. Reopen Rules and try again.");
    const lines = normalizeMemory(text);
    if (lines.length > cap) throw new Error(`Too long: ${lines.length} lines, the limit is ${cap}.`);
    return commit(file, lines, { scope, projectId: p?.id ?? "", label: labelOf(scope, kind) });
  });
}

export interface MemoryUpdate {
  scope: MemoryScope;
  kind: MemoryKind;
  /** What to fold in, e.g. "User found this answer too long". */
  item: string;
  /** The answer the user reacted to, if any. */
  context?: string;
}

/** Folds one item into a memory file. Resolves with the file path and new text. */
export function updateMemory(u: MemoryUpdate, p: Project): Promise<{ file: string; text: string; label: string }> {
  // Facts are about one codebase, so they always stay with the project; global memory is rules only.
  const scope: MemoryScope = u.kind === "facts" ? "project" : u.scope;
  const kind: MemoryKind = u.kind;
  const file = memoryFile(scope, kind, p);
  const label = labelOf(scope, kind);
  const cap = CAPS[kind];
  return serialize(file, async () => {
    const current = readText(file);
    const run = (prompt: string) => runOnce({ cwd: tutorDirOf(p), systemPrompt: "You edit small memory files. Reply with file content only.", prompt, timeoutMs: UPDATE_TIMEOUT });
    let lines = normalizeMemory(
      await run(
        memoryUpdatePrompt({
          fileLabel: kind === "rules" ? "rules for how to explain things to this user" : "facts about this codebase that the user taught",
          cap,
          current,
          item: u.item,
          context: (u.context ?? "").slice(0, 3000),
        }),
      ),
    );
    if (overCap(lines, cap)) lines = normalizeMemory(await run(memoryCompressPrompt({ cap, text: lines.join("\n") })));
    if (lines.length > cap) throw new Error(`Couldn't fit ${label} under ${cap} lines; edit them in Rules.`);
    const text = commit(file, lines, { scope, projectId: p.id, label });
    return { file, text, label };
  });
}
