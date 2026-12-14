import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { userContent, type ImageInput } from "./images.ts";

/**
 * Talks to Claude through the user's own `claude` CLI (their subscription).
 * Processes run with stream-json in and out so one process can stay warm and
 * answer many turns; start-up cost is paid before the user asks anything.
 */

export interface ProcOptions {
  cwd: string;
  systemPrompt: string;
  model?: string;
  /** Read-only code tools (Read, Grep, Glob), confined to cwd. */
  codeTools?: boolean;
}

export const DEFAULT_MODEL = process.env.TUTOR_MODEL || "claude-opus-5-5";
const CODE_TOOLS = "Read,Grep,Glob";

export function claudeArgs(o: ProcOptions): string[] {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", o.model || DEFAULT_MODEL,
    // Keep the user's own Claude Code setup (CLAUDE.md, hooks, MCP) out of tutor.
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--system-prompt", o.systemPrompt,
  ];
  if (o.codeTools) args.push("--restricted", "--tools", CODE_TOOLS, "--allowed-tools", CODE_TOOLS);
  else args.push("--tools", "");
  return args;
}

export interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}

export interface TurnResult {
  text: string;
  isError: boolean;
}

/**
 * One long-lived claude process. Events: "text" (delta string), "tool"
 * (ToolUse), "result" (TurnResult), "exit" (code).
 */
export class ClaudeProc extends EventEmitter {
  readonly opts: ProcOptions;
  private child: ChildProcess;
  private buf = "";
  private stderr = "";
  busy = false;
  alive = true;

  constructor(opts: ProcOptions) {
    super();
    this.opts = opts;
    this.child = spawn("claude", claudeArgs(opts), { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (d: string) => this.onData(d));
    this.child.stderr!.on("data", (d) => {
      this.stderr = (this.stderr + d).slice(-4000);
    });
    this.child.stdin!.on("error", () => {});
    this.child.on("error", (err) => this.die(-1, err.message));
    this.child.on("exit", (code) => this.die(code ?? -1, ""));
  }

  private die(code: number, why: string): void {
    if (!this.alive) return;
    this.alive = false;
    if (this.busy) {
      this.busy = false;
      const detail = (why || this.stderr.trim().split("\n").pop() || `claude exited (${code})`).slice(0, 300);
      this.emit("result", { text: detail, isError: true } satisfies TurnResult);
    }
    this.emit("exit", code);
  }

  private onData(d: string): void {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line.trim()) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.type === "stream_event") {
      const ev = m.event;
      if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") this.emit("text", ev.delta.text as string);
    } else if (m.type === "assistant") {
      for (const block of m.message?.content ?? []) {
        if (block.type === "tool_use") this.emit("tool", { name: block.name, input: block.input ?? {} } satisfies ToolUse);
      }
    } else if (m.type === "result") {
      this.busy = false;
      const isError = Boolean(m.is_error) || m.subtype !== "success";
      const text = typeof m.result === "string" ? m.result : (m.errors ?? []).join("; ") || m.subtype || "";
      this.emit("result", { text, isError } satisfies TurnResult);
    }
  }

  /** Sends one user turn, with any attached images. Listen for "text" and "result". */
  send(text: string, images: ImageInput[] = []): void {
    if (!this.alive) throw new Error("claude process is not running");
    if (this.busy) throw new Error("claude process is busy");
    this.busy = true;
    this.child.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: userContent(text, images) } }) + "\n");
  }

  /** Sends a turn and resolves with its final text. */
  ask(text: string, timeoutMs = 0, images: ImageInput[] = []): Promise<TurnResult> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (r: TurnResult) => {
        if (timer) clearTimeout(timer);
        this.off("result", done);
        resolve(r);
      };
      this.on("result", done);
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.kill();
          done({ text: `timed out after ${Math.round(timeoutMs / 1000)}s`, isError: true });
        }, timeoutMs);
      }
      try {
        this.send(text, images);
      } catch (err) {
        done({ text: (err as Error).message, isError: true });
      }
    });
  }

  kill(): void {
    if (this.alive) this.child.kill("SIGTERM");
  }
}

/** Spawns a process for a single question and returns its answer. Throws on error. */
export async function runOnce(o: ProcOptions & { prompt: string; timeoutMs: number; onTool?: (t: ToolUse) => void }): Promise<string> {
  const proc = new ClaudeProc(o);
  if (o.onTool) proc.on("tool", o.onTool);
  try {
    const r = await proc.ask(o.prompt, o.timeoutMs);
    if (r.isError) throw new Error(r.text || "claude failed");
    return r.text;
  } finally {
    proc.kill();
  }
}
