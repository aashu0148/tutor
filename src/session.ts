import { existsSync } from "node:fs";
import { relative } from "node:path";
import { startProc, type AgentProc, type ToolUse } from "./claude.ts";
import { defaultImageQuestion, type ImageInput } from "./images.ts";
import { MarkerFilter, type Marker } from "./markers.ts";
import { memoryBlock, onMemoryChange, updateMemory, type MemoryChange } from "./memory.ts";
import { loadMeta, notesForPrompt, notesReady, type NotesForPrompt } from "./notes.ts";
import { checkSystemPrompt, checkUserPrompt, chatSystemPrompt } from "./prompts.ts";
import { tutorDirOf, type Checkout } from "./registry.ts";

/**
 * One session per open checkout (a project seen through one of its worktrees):
 * each has its own conversation and reads that worktree's code. A warm chat process that answers from the
 * notes, plus a spare code-checker process waiting for "let me double-check".
 * Both are spawned when the project opens so nobody waits for start-up.
 */

export type Emit = (event: string, data: unknown) => void;

export interface Message {
  id: number;
  role: "user" | "tutor" | "check";
  text: string;
  at: string;
  error?: boolean;
  /** Images the user attached (user messages only). Kept in memory like the rest of the chat. */
  images?: ImageInput[];
}

const IDLE_MS = 30 * 60_000;
const MAX_LIVE = 3;
const RECAP_MESSAGES = 8;

let nextId = 1;

export class Session {
  project: Checkout;
  transcript: Message[] = [];
  lastUsed = Date.now();
  busy = false;
  private chat?: AgentProc;
  private notes?: NotesForPrompt;
  private spare?: AgentProc;
  private pending: string[] = [];

  constructor(project: Checkout) {
    this.project = project;
  }

  get live(): boolean {
    return Boolean(this.chat?.alive || this.spare?.alive);
  }

  get warm(): boolean {
    return Boolean(this.chat?.alive);
  }

  /** Spawns whatever isn't running yet. Cheap to call repeatedly. */
  open(): void {
    this.lastUsed = Date.now();
    if (!this.chat?.alive) this.spawnChat();
    if (!this.spare?.alive) this.spare = this.spawnChecker();
  }

  private spawnChat(): void {
    const ready = notesReady(this.project);
    this.notes = ready ? notesForPrompt(this.project) : undefined;
    this.chat = startProc({
      cwd: this.project.dir,
      systemPrompt: chatSystemPrompt({
        projectName: this.project.name,
        branch: this.project.branch,
        notesFrom: ready ? loadMeta(tutorDirOf(this.project)).builtFrom : undefined,
        ...memoryBlock(this.project),
        notesBlock: this.notes?.systemBlock ?? "",
        notesReady: ready,
      }),
    });
  }

  private spawnChecker(): AgentProc {
    return startProc({
      cwd: this.project.dir,
      codeTools: true,
      systemPrompt: checkSystemPrompt({ projectName: this.project.name, branch: this.project.branch, ...memoryBlock(this.project) }),
    });
  }

  /** Kills the processes; the transcript stays for the UI. */
  close(): void {
    this.chat?.kill();
    this.spare?.kill();
    this.chat = undefined;
    this.spare = undefined;
  }

  /** New chat: forget the conversation and start fresh processes. */
  reset(): void {
    this.close();
    this.transcript = [];
    this.pending = [];
    this.open();
  }

  /**
   * Notes were rebuilt: restart the chat with the new notes but keep the
   * thread going by handing it a short recap of the conversation.
   */
  refreshAfterNotes(): void {
    if (this.busy) return;
    const hadChat = this.chat?.alive;
    this.close();
    const recap = this.recap();
    if (recap) this.pending.unshift(recap);
    if (hadChat || this.transcript.length) this.open();
  }

  /** Memory changed: the chat hears it in its next turn; the spare checker restarts to pick it up. */
  memoryChanged(c: MemoryChange): void {
    this.pending.push(`Memory updated (${c.label}), follow it from now on:\n${c.text.trim() || "(empty)"}`);
    if (this.spare && !this.spare.busy) {
      this.spare.kill();
      this.spare = this.spawnChecker();
    }
  }

  private recap(): string {
    const last = this.transcript.slice(-RECAP_MESSAGES);
    if (!last.length) return "";
    return `Conversation so far (recap):\n${last.map((m) => `${m.role === "user" ? "User" : "You"}: ${m.text.slice(0, 600)}${m.images?.length ? ` (with ${m.images.length} image${m.images.length > 1 ? "s" : ""})` : ""}`).join("\n")}`;
  }

  private push(role: Message["role"], text: string, error = false): Message {
    const m: Message = { id: nextId++, role, text, at: new Date().toISOString(), error };
    this.transcript.push(m);
    return m;
  }

  /**
   * Answers a question. `recheckId` instead re-checks an earlier answer
   * against the code (the "Check the code" button).
   */
  async ask(text: string, emit: Emit, opts: { forceCheck?: boolean; recheckId?: number; images?: ImageInput[] } = {}): Promise<void> {
    if (this.busy) {
      emit("error", { message: "Still answering the last question." });
      return;
    }
    this.busy = true;
    this.lastUsed = Date.now();
    try {
      if (opts.recheckId !== undefined) {
        const i = this.transcript.findIndex((m) => m.id === opts.recheckId);
        const question = [...this.transcript.slice(0, Math.max(i, 0))].reverse().find((m) => m.role === "user");
        if (i < 0 || !question) {
          emit("error", { message: "Couldn't find that answer anymore." });
          return;
        }
        await this.check(question.text, this.transcript[i].text, "", emit, question.images ?? []);
        return;
      }
      const images = opts.images ?? [];
      if (!text.trim() && images.length) text = defaultImageQuestion(images.length);
      const userMsg = this.push("user", text);
      if (images.length) userMsg.images = images;
      emit("user", userMsg);
      if (opts.forceCheck) {
        await this.check(text, "", "", emit, images);
        return;
      }
      if (!this.chat?.alive) this.spawnChat();
      const { shown, markers, error } = await this.quickAnswer(text, images, emit);
      if (error) return;
      const remembers = markers.filter((m): m is Extract<Marker, { type: "remember" }> => m.type === "remember");
      const check = markers.find((m) => m.type === "check");
      await Promise.all([
        ...remembers.map((m) => this.remember(m, shown, emit)),
        check ? this.check(text, shown, check.text, emit, images) : Promise.resolve(),
      ]);
    } finally {
      this.busy = false;
      this.lastUsed = Date.now();
      emit("done", {});
    }
  }

  private quickAnswer(text: string, images: ImageInput[], emit: Emit): Promise<{ shown: string; markers: Marker[]; error: boolean }> {
    const chat = this.chat!;
    const filter = new MarkerFilter();
    let shown = "";
    const parts = [...this.pending.splice(0), this.notes?.perQuestion(text) ?? "", text].filter(Boolean);
    return new Promise((resolve) => {
      const onText = (d: string) => {
        const out = filter.push(d);
        if (out) {
          shown += out;
          emit("delta", { text: out });
        }
      };
      const onResult = (r: { text: string; isError: boolean }) => {
        chat.off("text", onText);
        chat.off("result", onResult);
        const tail = filter.end();
        if (tail) {
          shown += tail;
          emit("delta", { text: tail });
        }
        if (r.isError) {
          if (!chat.alive) this.chat = undefined;
          const m = this.push("tutor", `Something went wrong: ${r.text}`, true);
          emit("error", { message: m.text });
          resolve({ shown, markers: [], error: true });
          return;
        }
        const m = this.push("tutor", shown.trim());
        emit("answer", m);
        resolve({ shown: shown.trim(), markers: filter.markers, error: false });
      };
      chat.on("text", onText);
      chat.on("result", onResult);
      try {
        chat.send(parts.join("\n\n"), images);
      } catch (err) {
        onResult({ text: (err as Error).message, isError: true });
      }
    });
  }

  private async remember(m: Extract<Marker, { type: "remember" }>, answer: string, emit: Emit): Promise<void> {
    emit("memory", { status: "saving", scope: m.scope, kind: m.kind, text: m.text });
    try {
      const r = await updateMemory({ scope: m.scope, kind: m.kind === "fact" ? "facts" : "rules", item: m.text, context: answer }, this.project);
      emit("memory", { status: "saved", label: r.label, text: m.text });
    } catch (err) {
      emit("memory", { status: "error", message: (err as Error).message });
    }
  }

  /** Feedback chips and the "everywhere" toggle land here. */
  feedback(item: string, scope: "project" | "global", kind: "rules" | "facts", context: string): Promise<{ label: string; text: string }> {
    return updateMemory({ scope, kind, item, context }, this.project);
  }

  private async check(question: string, quickAnswer: string, what: string, emit: Emit, images: ImageInput[] = []): Promise<void> {
    emit("checking", {});
    const proc = this.spare?.alive && !this.spare.busy ? this.spare : this.spawnChecker();
    this.spare = this.spawnChecker(); // next check starts warm too
    const filter = new MarkerFilter();
    let shown = "";
    let usedTools = false;
    const onTool = (t: ToolUse) => {
      usedTools = true;
      emit("check_status", { text: this.toolLabel(t) });
    };
    const onText = (d: string) => {
      const out = filter.push(d);
      if (out) {
        shown += out;
        emit("check_delta", { text: out });
      }
    };
    proc.on("tool", onTool);
    proc.on("text", onText);
    const notes = notesReady(this.project) ? (this.notes ?? notesForPrompt(this.project)).relevant(`${question} ${what}`) : "";
    const r = await proc.ask(checkUserPrompt({ question, quickAnswer, what, notes }), 5 * 60_000, images);
    proc.kill();
    const tail = filter.end();
    if (tail) emit("check_delta", { text: tail });
    shown = (shown + tail).trim();
    if (r.isError) {
      const m = this.push("check", `Couldn't check the code: ${r.text}`, true);
      emit("check_error", { message: m.text });
      return;
    }
    // Streaming can miss text the CLI only reports in the final result.
    if (!shown) {
      shown = r.text.trim();
      emit("check_delta", { text: shown });
    }
    // No tool ran (small talk): it's a plain answer, not a checked one.
    if (!usedTools) {
      const m = this.push("tutor", shown);
      emit("check_answer", m);
      return;
    }
    const m = this.push("check", shown);
    this.pending.push(`Double-check result (from the real code) for "${question.slice(0, 200)}":\n${shown}`);
    emit("check_answer", m);
  }

  private toolLabel(t: ToolUse): string {
    const i = t.input as Record<string, string>;
    const rel = (p: string) => (p ? relative(this.project.dir, p) || p : "");
    if (t.name === "Grep") return `searching for “${String(i.pattern ?? "").slice(0, 60)}”`;
    if (t.name === "Glob") return `looking for ${String(i.pattern ?? "files").slice(0, 60)}`;
    if (t.name === "Read") return `reading ${rel(i.file_path).slice(0, 80)}`;
    if (t.name === "Bash") return `running ${String(i.command ?? "").slice(0, 60)}`;
    return t.name.toLowerCase();
  }
}

// ---------- manager ----------

const sessions = new Map<string, Session>();
const keyOf = (c: Pick<Checkout, "id" | "dir">) => `${c.id}\0${c.dir}`;

export function getSession(c: Checkout): Session {
  let s = sessions.get(keyOf(c));
  if (!s) {
    s = new Session(c);
    sessions.set(keyOf(c), s);
  }
  return s;
}

export function peekSession(c: Checkout): Session | undefined {
  return sessions.get(keyOf(c));
}

/** All sessions of a project, one per worktree that was opened. */
export function sessionsOf(projectId: string): Session[] {
  return [...sessions.values()].filter((s) => s.project.id === projectId);
}

/** Opens a checkout's session and closes the least recently used ones beyond the limit. */
export function openSession(c: Checkout): Session {
  const s = getSession(c);
  s.open();
  const live = [...sessions.values()].filter((x) => x.live && x !== s).sort((a, b) => a.lastUsed - b.lastUsed);
  while (live.length > MAX_LIVE - 1) {
    const old = live.shift()!;
    if (!old.busy) old.close();
  }
  return s;
}

/** Drops every session of a project (it was removed). */
export function dropSessions(projectId: string): void {
  for (const [key, s] of sessions) {
    if (s.project.id !== projectId) continue;
    s.close();
    sessions.delete(key);
  }
}

onMemoryChange((c) => {
  for (const s of sessions.values()) if (c.scope === "global" || s.project.id === c.projectId) s.memoryChanged(c);
});

export function closeAll(): void {
  for (const s of sessions.values()) s.close();
}

setInterval(() => {
  const now = Date.now();
  for (const [key, s] of sessions) {
    // A deleted worktree takes its conversation with it.
    if (!s.busy && !existsSync(s.project.dir)) {
      s.close();
      sessions.delete(key);
    } else if (s.live && !s.busy && now - s.lastUsed > IDLE_MS) s.close();
  }
}, 60_000).unref();
