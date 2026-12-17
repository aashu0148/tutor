import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ProcOptions, ToolUse, TurnResult } from "./claude.ts";
import type { ImageInput } from "./images.ts";
import { askTurn } from "./turn.ts";

/**
 * Fallback to the OpenAI Codex CLI when `claude` is not installed.
 * `codex exec` answers one turn per process, so each turn spawns a new one and
 * later turns continue the same thread with `codex exec resume <id>`.
 */

export type AgentKind = "claude" | "codex";

/** Full path of an executable on PATH, or null. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // not here
    }
  }
  return null;
}

/** TUTOR_AGENT forces a CLI; otherwise claude when installed, else codex when installed. */
export function pickAgent(env: NodeJS.ProcessEnv = process.env, find: (name: string, env: NodeJS.ProcessEnv) => string | null = findOnPath): AgentKind {
  const forced = env.TUTOR_AGENT?.trim().toLowerCase();
  if (forced === "claude" || forced === "codex") return forced;
  if (find("claude", env)) return "claude";
  if (find("codex", env)) return "codex";
  return "claude";
}

/**
 * Arguments for one Codex turn. Always read-only; without code tools the shell
 * is switched off. The Claude model name is never passed (Codex rejects it), so
 * Codex uses its own default model.
 */
export function codexArgs(o: ProcOptions, threadId?: string, imagePaths: string[] = []): string[] {
  return [
    "exec",
    ...(threadId ? ["resume"] : []),
    // -i takes several values, so it goes first and the next flag ends it.
    ...imagePaths.flatMap((p) => ["-i", p]),
    "--json",
    "--skip-git-repo-check",
    // Keeps the user's Codex MCP servers (which run outside the sandbox) out of tutor.
    "--ignore-user-config",
    "-c", `developer_instructions=${JSON.stringify(o.systemPrompt)}`,
    ...(o.codeTools ? [] : ["--disable", "shell_tool"]),
    ...(threadId ? ["-c", 'sandbox_mode="read-only"', threadId] : ["-s", "read-only", "-C", o.cwd]),
    "-",
  ];
}

/** Codex wraps API errors as a JSON string; returns the readable message inside. */
export function codexErrorText(msg: string): string {
  try {
    const parsed = JSON.parse(msg);
    if (typeof parsed?.error?.message === "string") return parsed.error.message;
  } catch {
    // plain text
  }
  return msg;
}

/** Codex reports shell calls as `/bin/bash -lc '<cmd>'`; returns the inner command. */
export function unwrapShell(cmd: string): string {
  const m = cmd.match(/^\/bin\/(?:ba|z)?sh -lc '([\s\S]*)'$/);
  return m ? m[1].replace(/'\\''/g, "'") : cmd;
}

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/**
 * Same surface as ClaudeProc: events "text" (the final answer, once per turn),
 * "tool" (ToolUse), "result" (TurnResult), "exit".
 */
export class CodexProc extends EventEmitter {
  readonly opts: ProcOptions;
  busy = false;
  alive = true;
  private child?: ChildProcess;
  private threadId?: string;
  private buf = "";
  private stderr = "";
  private lastText = "";
  private failure = "";

  constructor(opts: ProcOptions) {
    super();
    this.opts = opts;
  }

  /** Sends one user turn, with any attached images. Listen for "text" and "result". */
  send(text: string, images: ImageInput[] = []): void {
    if (!this.alive) throw new Error("codex process is not running");
    if (this.busy) throw new Error("codex process is busy");
    const imageDir = images.length ? mkdtempSync(join(tmpdir(), "tutor-codex-")) : undefined;
    const paths = images.map((img, n) => {
      const file = join(imageDir!, `img-${n + 1}.${IMAGE_EXT[img.mediaType] ?? "png"}`);
      writeFileSync(file, Buffer.from(img.data, "base64"));
      return file;
    });
    this.busy = true;
    this.buf = "";
    this.stderr = "";
    this.lastText = "";
    this.failure = "";

    const child = spawn("codex", codexArgs(this.opts, this.threadId, paths), { cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      if (this.child === child) this.onData(d);
    });
    child.stderr!.on("data", (d) => {
      this.stderr = (this.stderr + d).slice(-4000);
    });
    child.stdin!.on("error", () => {});
    child.on("error", (err) => {
      if (!this.failure) this.failure = err.message;
    });
    child.on("close", (code) => {
      if (imageDir) rmSync(imageDir, { recursive: true, force: true });
      // The previous turn's process can close after the next turn has started.
      if (this.child !== child) return;
      this.child = undefined;
      if (this.busy) {
        this.busy = false;
        const detail = (this.failure || this.stderr.trim().split("\n").pop() || `codex exited (${code})`).slice(0, 300);
        this.emit("result", { text: detail, isError: true } satisfies TurnResult);
      }
      if (!this.alive) this.emit("exit", code ?? -1);
    });
    child.stdin!.end(text);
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
    const item = m.item ?? {};
    if (m.type === "thread.started" && typeof m.thread_id === "string") {
      this.threadId = m.thread_id;
    } else if (m.type === "item.started" && item.type === "command_execution") {
      this.emit("tool", { name: "Bash", input: { command: unwrapShell(String(item.command ?? "")) } } satisfies ToolUse);
    } else if (m.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
      this.lastText = item.text;
    } else if (m.type === "turn.completed" && this.busy) {
      this.busy = false;
      if (this.lastText) this.emit("text", this.lastText);
      this.emit("result", { text: this.lastText, isError: false } satisfies TurnResult);
    } else if (m.type === "turn.failed") {
      this.failure = codexErrorText(String(m.error?.message ?? "codex turn failed"));
    } else if (m.type === "error" && typeof m.message === "string") {
      this.failure = codexErrorText(m.message);
    }
  }

  /** Sends a turn and resolves with its final text. */
  ask(text: string, timeoutMs = 0, images: ImageInput[] = []): Promise<TurnResult> {
    return askTurn(this, text, timeoutMs, images);
  }

  kill(): void {
    if (!this.alive) return;
    this.alive = false;
    if (this.child) this.child.kill("SIGTERM");
    else this.emit("exit", 0);
  }
}
