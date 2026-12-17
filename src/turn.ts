import type { EventEmitter } from "node:events";
import type { TurnResult } from "./claude.ts";
import type { ImageInput } from "./images.ts";

/** What askTurn needs from a model process (ClaudeProc or CodexProc). */
export interface TurnProc extends EventEmitter {
  send(text: string, images?: ImageInput[]): void;
  kill(): void;
}

/** Sends a turn and resolves with its final text; kills the process if it times out. */
export function askTurn(proc: TurnProc, text: string, timeoutMs = 0, images: ImageInput[] = []): Promise<TurnResult> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = (r: TurnResult) => {
      if (timer) clearTimeout(timer);
      proc.off("result", done);
      resolve(r);
    };
    proc.on("result", done);
    if (timeoutMs) {
      timer = setTimeout(() => {
        proc.kill();
        done({ text: `timed out after ${Math.round(timeoutMs / 1000)}s`, isError: true });
      }, timeoutMs);
    }
    try {
      proc.send(text, images);
    } catch (err) {
      done({ text: (err as Error).message, isError: true });
    }
  });
}
