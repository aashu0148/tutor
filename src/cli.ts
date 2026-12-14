import { spawn, execFile, execFileSync } from "node:child_process";
import { existsSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureExcluded, initProjectDir, resolveRepo } from "./paths.ts";
import { ensureDir, serverPort, tutorHome, VERSION } from "./util.ts";

const BASE = `http://127.0.0.1:${serverPort()}`;
const SERVER = fileURLToPath(new URL("./server.ts", import.meta.url));
// Set up by service.sh: the login item that keeps the server running.
const SERVICE_SH = fileURLToPath(new URL("../service.sh", import.meta.url));
const SERVICE_PLIST = join(homedir(), "Library", "LaunchAgents", "local.tutor.server.plist");
const hasService = () => existsSync(SERVICE_PLIST);

const HELP = `tutor ${VERSION}: ask your codebase questions, get short plain-English answers.

  tutor [path]            set up tutor in this repo (or path) and open it in the browser
  tutor rescan [--full]   refresh the notes for this repo (--full rebuilds everything)
  tutor list              repos tutor knows about
  tutor status            is the server running
  tutor stop              stop the server

Keep the server always running (login item, reloads itself on code changes): ./service.sh install

Env: TUTOR_PORT (default 7337), TUTOR_HOME (default ~/.tutor), TUTOR_MODEL (default claude-opus-5-5), TUTOR_NO_OPEN=1.`;

async function api(path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  const res = await fetch(BASE + path, {
    method: init.method ?? "GET",
    headers: init.body !== undefined || init.method === "POST" ? { "content-type": "application/json" } : {},
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function healthy(): Promise<boolean> {
  try {
    const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch {
    return false;
  }
}

async function ensureServer(): Promise<void> {
  if (await healthy()) return;
  if (hasService()) {
    execFileSync(SERVICE_SH, ["start"], { stdio: "ignore" });
    return;
  }
  ensureDir(tutorHome());
  const log = openSync(join(tutorHome(), "server.log"), "a");
  const child = spawn(process.execPath, [SERVER], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await healthy()) return;
  }
  throw new Error(`The server didn't start. See ${join(tutorHome(), "server.log")}`);
}

function openBrowser(url: string): void {
  if (process.env.TUTOR_NO_OPEN === "1") return;
  execFile("open", [url], () => {});
}

async function cmdOpen(path: string): Promise<void> {
  const repo = resolveRepo(path);
  ensureExcluded(repo.commonDir);
  initProjectDir(repo.tutorDir);
  await ensureServer();
  // The path itself (not the main checkout) so the browser opens on the worktree the user is in.
  const p = await api("/api/projects", { method: "POST", body: { path: repo.root ?? repo.home } });
  const url = `${BASE}/#/p/${encodeURIComponent(p.id)}${p.checkout ? `?wt=${encodeURIComponent(p.checkout.path)}` : ""}`;
  const where = p.worktrees.length > 1 && p.checkout ? ` (worktree on ${p.checkout.branch ?? `detached ${p.checkout.head}`})` : "";
  const state = p.notes.ready ? (p.notes.behind ? `notes are ${p.notes.behind} commit${p.notes.behind === 1 ? "" : "s"} behind` : "notes are up to date") : "no notes yet: click Build notes in the browser";
  console.log(`${p.name}${where}: ${state}\n${url}`);
  openBrowser(url);
}

async function cmdRescan(full: boolean): Promise<void> {
  const repo = resolveRepo(process.cwd());
  await ensureServer();
  const p = await api("/api/projects", { method: "POST", body: { path: repo.root ?? repo.home } });
  // The server always builds from the main checkout; wt only picks which status to show.
  const wt = p.checkout ? `?wt=${encodeURIComponent(p.checkout.path)}` : "";
  await api(`/api/projects/${encodeURIComponent(p.id)}/rescan${wt}`, { method: "POST", body: { full } });
  let last = "";
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    const s = await api(`/api/projects/${encodeURIComponent(p.id)}${wt}`);
    const b = s.build;
    const line = !b ? "" : b.phase === "areas" ? `reading the code: ${b.done}/${b.total} areas` : b.phase === "overview" ? "writing the overview" : "";
    if (line && line !== last) console.log(line);
    last = line;
    if (!b || b.phase === "done") {
      console.log(b?.failed?.length ? `done (couldn't read: ${b.failed.join(", ")})` : "done");
      return;
    }
    if (b.phase === "failed") throw new Error(b.error ?? "build failed");
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "-h":
    case "--help":
    case "help":
      console.log(HELP);
      return;
    case "-v":
    case "--version":
      console.log(VERSION);
      return;
    case "rescan":
      return cmdRescan(rest.includes("--full"));
    case "list": {
      await ensureServer();
      const all = await api("/api/projects");
      if (!all.length) console.log("No repos yet. Run tutor inside one.");
      for (const p of all) {
        const wts = p.worktrees.length > 1 ? `  (${p.worktrees.length} worktrees)` : p.worktrees.length ? "" : "  (no checkout found)";
        console.log(`${p.name.padEnd(24)} ${p.notes.ready ? (p.notes.behind ? `${p.notes.behind} behind` : "up to date") : p.notes.state}  ${p.root}${wts}`);
      }
      return;
    }
    case "status":
      console.log((await healthy()) ? `running on ${BASE}` : "not running");
      return;
    case "stop":
      // Under the login item a plain shutdown would leave the watcher idling on a dead server.
      if (hasService()) {
        execFileSync(SERVICE_SH, ["stop"], { stdio: "inherit" });
        return;
      }
      if (!(await healthy())) return console.log("not running");
      await api("/api/shutdown", { method: "POST" });
      console.log("stopped");
      return;
    default:
      if (cmd?.startsWith("-")) {
        console.log(HELP);
        process.exitCode = 1;
        return;
      }
      return cmdOpen(cmd ?? process.cwd());
  }
}

main().catch((err) => {
  console.error(`tutor: ${(err as Error).message}`);
  process.exit(1);
});
