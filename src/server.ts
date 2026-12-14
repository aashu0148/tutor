import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseImages, type ImageInput } from "./images.ts";
import { MemoryConflictError, readMemory, writeMemory, type MemoryKind, type MemoryScope } from "./memory.ts";
import { buildProgress, loadMeta, loadNotes, notesReady, startBuild, staleness } from "./notes.ts";
import { ensureExcluded, initProjectDir, resolveRepo } from "./paths.ts";
import { addProject, checkoutOf, getProject, homeCheckout, listProjects, removeProject, tutorDirOf, worktreesOf, type Checkout, type Project } from "./registry.ts";
import { closeAll, dropSessions, getSession, openSession, peekSession, sessionsOf } from "./session.ts";
import { serverPort, tutorHome, VERSION, writeAtomic } from "./util.ts";

/** Local-only server: the web UI plus a small JSON/SSE API. */

const PORT = serverPort();
const WEB_DIR = resolve(fileURLToPath(new URL("../web/", import.meta.url)));
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 1_000_000): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "Request too large");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

function projectOr404(id: string): Project {
  const p = getProject(id);
  if (!p) throw new HttpError(404, "Unknown project");
  return p;
}

/**
 * The worktree a request is about (`?wt=<path>`). Reads fall back to the default
 * checkout when that worktree is gone; actions refuse, so nothing runs against
 * code the user didn't pick.
 */
function checkoutFor(p: Project, url: URL, strict: boolean): Checkout {
  const wt = url.searchParams.get("wt") || undefined;
  const worktrees = worktreesOf(p);
  if (strict && wt && !worktrees.some((w) => w.path === wt)) throw new HttpError(410, "That worktree no longer exists.");
  const c = checkoutOf(p, wt, worktrees);
  if (!c) throw new HttpError(410, `${p.name} has no checkout left at ${p.root}.`);
  return c;
}

/**
 * A project's status as seen from one checkout (its chat session is per worktree).
 * Staleness is measured on the home checkout: that is what the notes describe,
 * and what Refresh rebuilds from, so a feature branch never shows them as behind.
 */
async function projectStatus(p: Project, wt?: string) {
  const worktrees = worktreesOf(p);
  const c = checkoutOf(p, wt, worktrees);
  const home = homeCheckout(p, worktrees);
  const meta = loadMeta(tutorDirOf(p));
  const s = home ? await staleness(home) : undefined;
  const session = c && peekSession(c);
  const state = s?.state ?? meta.status;
  return {
    ...p,
    worktrees,
    checkout: c ? worktrees.find((w) => w.path === c.dir) : null,
    notes: {
      state,
      ready: notesReady(p),
      builtAt: meta.builtAt,
      builtFrom: meta.builtFrom,
      areas: meta.areas.length,
      failedAreas: meta.failedAreas ?? [],
      behind: s?.behind ?? 0,
      changedAreas: s?.changedAreas ?? [],
      newFiles: s?.newFiles ?? 0,
      missingBase: s?.missingBase ?? false,
      error: state === "failed" ? meta.error ?? buildProgress(p)?.error : undefined,
    },
    build: buildProgress(p),
    warm: session?.warm ?? false,
    busy: session?.busy ?? false,
  };
}

/** Registers the repo that `path` is in; returns it with the worktree `path` belongs to. */
function registerPath(path: string): { project: Project; dir?: string } {
  const repo = resolveRepo(path);
  ensureExcluded(repo.commonDir);
  initProjectDir(repo.tutorDir);
  return { project: addProject(repo), dir: repo.root ?? undefined };
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  const file = normalize(join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR + sep)) throw new HttpError(403, "Forbidden");
  let body: Buffer;
  try {
    body = readFileSync(file);
  } catch {
    throw new HttpError(404, "Not found");
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
  res.end(req.method === "HEAD" ? undefined : body);
}

async function handleAsk(req: IncomingMessage, res: ServerResponse, c: Checkout): Promise<void> {
  // Images make this the one route allowed a big body (the browser already shrinks them).
  const body = await readBody(req, 25_000_000);
  const text = String(body.text ?? "").slice(0, 20_000);
  const recheckId = Number.isInteger(body.recheckId) ? (body.recheckId as number) : undefined;
  let images: ImageInput[];
  try {
    images = parseImages(body.images);
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  if (!text.trim() && !images.length && recheckId === undefined) throw new HttpError(400, "Empty question");
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
  const emit = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  await openSession(c).ask(text, emit, { forceCheck: Boolean(body.forceCheck), recheckId, images });
  res.end();
}

function memoryTarget(url: URL): { scope: MemoryScope; kind: MemoryKind; project?: Project } {
  const scope = url.searchParams.get("scope") === "global" ? "global" : "project";
  const kind: MemoryKind = url.searchParams.get("file") === "facts" ? "facts" : "rules";
  if (scope === "global") return { scope, kind: "rules" };
  return { scope, kind, project: projectOr404(url.searchParams.get("project") ?? "") };
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!ALLOWED_HOSTS.has(String(req.headers.host ?? ""))) throw new HttpError(403, "Forbidden host");
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (!path.startsWith("/api/")) {
    if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");
    return serveStatic(req, res, path);
  }
  // Writes must come from this app's own page (or a non-browser client such as
  // the CLI, which sends no Origin) and be exactly JSON. Together these stop
  // other websites from driving the server: a cross-site page always sends its
  // Origin, and a JSON content type forces a CORS preflight we never approve.
  if (method !== "GET" && method !== "HEAD") {
    const origin = req.headers.origin;
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) throw new HttpError(403, "Forbidden origin");
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new HttpError(415, "Send JSON");
  }

  if (path === "/api/health") return json(res, 200, { ok: true, version: VERSION, pid: process.pid });
  if (path === "/api/shutdown" && method === "POST") {
    json(res, 200, { ok: true });
    setTimeout(() => shutdown(), 50);
    return;
  }
  if (path === "/api/projects" && method === "GET") return json(res, 200, await Promise.all(listProjects().map(projectStatus)));
  if (path === "/api/projects" && method === "POST") {
    const body = await readBody(req);
    if (!body.path) throw new HttpError(400, "path required");
    try {
      const r = registerPath(String(body.path));
      return json(res, 200, await projectStatus(r.project, r.dir));
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }
  if (path === "/api/rules") {
    const t = memoryTarget(url);
    if (method === "GET") return json(res, 200, { text: readMemory(t.scope, t.kind, t.project) });
    if (method === "PUT") {
      const body = await readBody(req);
      try {
        return json(res, 200, { text: await writeMemory(t.scope, t.kind, String(body.text ?? ""), t.project, String(body.base ?? "")) });
      } catch (err) {
        throw new HttpError(err instanceof MemoryConflictError ? 409 : 400, (err as Error).message);
      }
    }
  }

  const m = /^\/api\/projects\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
  if (m) {
    const p = projectOr404(decodeURIComponent(m[1]));
    const action = m[2] ?? "";
    const wt = url.searchParams.get("wt") || undefined;
    if (action === "" && method === "GET") return json(res, 200, await projectStatus(p, wt));
    if (action === "" && method === "DELETE") {
      dropSessions(p.id);
      removeProject(p.id);
      return json(res, 200, { ok: true });
    }
    if (action === "notes" && method === "GET") return json(res, 200, loadNotes(p));
    if (action === "open" && method === "POST") {
      const c = checkoutFor(p, url, false);
      const s = openSession(c);
      return json(res, 200, { ...(await projectStatus(p, c.dir)), transcript: s.transcript });
    }
    if (action === "ask" && method === "POST") return handleAsk(req, res, checkoutFor(p, url, true));
    if (action === "reset" && method === "POST") {
      getSession(checkoutFor(p, url, true)).reset();
      return json(res, 200, { ok: true });
    }
    if (action === "rescan" && method === "POST") {
      const body = await readBody(req);
      // Notes are shared by every worktree, so they are always built from the home
      // checkout: one feature branch's changes never replace what the others read.
      const home = homeCheckout(p);
      if (!home) throw new HttpError(410, `${p.name} has no checkout left at ${p.root}.`);
      initProjectDir(tutorDirOf(p));
      startBuild(home, { full: Boolean(body.full) }, () => sessionsOf(p.id).forEach((s) => s.refreshAfterNotes()));
      return json(res, 200, await projectStatus(p, url.searchParams.get("wt") || undefined));
    }
    if (action === "feedback" && method === "POST") {
      const c = checkoutFor(p, url, true);
      const body = await readBody(req);
      const scope = body.scope === "global" ? "global" : "project";
      const kind = body.kind === "facts" ? "facts" : "rules";
      const item = String(body.item ?? "").slice(0, 2000);
      if (!item.trim()) throw new HttpError(400, "item required");
      try {
        const r = await getSession(c).feedback(item, scope, kind, String(body.answer ?? ""));
        return json(res, 200, r);
      } catch (err) {
        throw new HttpError(500, (err as Error).message);
      }
    }
  }
  throw new HttpError(404, "Not found");
}

const server = createServer((req, res) => {
  route(req, res).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) res.end();
    else json(res, status, { error: (err as Error).message });
  });
});

const stateFile = join(tutorHome(), "server.json");

function shutdown(): void {
  closeAll();
  try {
    rmSync(stateFile);
  } catch {}
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${PORT} is already in use.` : err.message);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  writeAtomic(stateFile, JSON.stringify({ port: PORT, pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
  console.log(`tutor ${VERSION} listening on http://127.0.0.1:${PORT}`);
});
