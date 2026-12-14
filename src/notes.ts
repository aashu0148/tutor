import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { areaFiles, areaIndex, areaPathspecs, isNoise, listRepoFiles, planAreas, refreshPlan, type Area, type RepoFile } from "./areas.ts";
import { runOnce } from "./claude.ts";
import { areaNotePrompt, overviewPrompt } from "./prompts.ts";
import { tutorDirOf, type Checkout, type Project } from "./registry.ts";
import { git, gitAsync, mapLimit, readJson, readText, writeAtomic } from "./util.ts";

/**
 * Everything tutor knows about a repo lives in its tutor folder (see tutorDirOf),
 * shared by all its worktrees. Builds and staleness read the code of one checkout.
 */

export interface Meta {
  version: 1;
  status: "none" | "building" | "ready" | "failed";
  builtAtCommit?: string;
  builtAt?: string;
  /** Branch of the checkout the notes were last built from. */
  builtFrom?: string | null;
  areas: Area[];
  failedAreas?: string[];
  error?: string;
}

export interface BuildProgress {
  phase: "planning" | "areas" | "overview" | "done" | "failed";
  done: number;
  total: number;
  failed: string[];
  full: boolean;
  error?: string;
}

export interface Staleness {
  state: Meta["status"];
  behind: number;
  changedAreas: string[];
  newFiles: number;
  missingBase: boolean;
}

const AREA_TIMEOUT = 8 * 60_000;
const OVERVIEW_TIMEOUT = 5 * 60_000;
const CONCURRENCY = 4;
const ALL_NOTES_BUDGET = 60_000;

const metaFile = (dir: string) => join(dir, "meta.json");
const areaNoteFile = (dir: string, slug: string) => join(dir, "notes", "areas", `${slug}.md`);
const overviewFile = (dir: string) => join(dir, "notes", "overview.md");

export function loadMeta(dir: string): Meta {
  return readJson<Meta>(metaFile(dir), { version: 1, status: "none", areas: [] });
}

function saveMeta(dir: string, meta: Meta): void {
  writeAtomic(metaFile(dir), JSON.stringify(meta, null, 2) + "\n");
}

const builds = new Map<string, BuildProgress>();

export function buildProgress(p: Project): BuildProgress | undefined {
  return builds.get(p.id);
}

export function isBuilding(p: Project): boolean {
  const b = builds.get(p.id);
  return !!b && (b.phase === "planning" || b.phase === "areas" || b.phase === "overview");
}

/** Files changed between a commit and HEAD, minus noise (lockfiles, images…). NUL-split so odd names survive. */
async function changedFiles(root: string, base: string): Promise<string[]> {
  const out = await gitAsync(root, ["diff", "--name-only", "-z", base, "HEAD"]);
  return out.split("\0").filter((f) => f && !isNoise(f));
}

const staleCache = new Map<string, { key: string; value: Staleness }>();

/** How far the notes are behind this checkout's HEAD. Cached per (checkout, HEAD, build) since the UI polls it. */
export async function staleness(p: Checkout): Promise<Staleness> {
  const meta = loadMeta(tutorDirOf(p));
  const state: Meta["status"] = isBuilding(p) ? "building" : meta.status === "building" ? "failed" : meta.status;
  const base: Staleness = { state, behind: 0, changedAreas: [], newFiles: 0, missingBase: false };
  if (!meta.builtAtCommit || state === "building") return base;
  let head: string;
  try {
    head = await gitAsync(p.dir, ["rev-parse", "HEAD"]);
  } catch {
    return base;
  }
  const key = `${head}|${meta.builtAtCommit}|${meta.builtAt}|${state}`;
  const hit = staleCache.get(`${p.id}\0${p.dir}`);
  if (hit?.key === key) return hit.value;
  let value: Staleness;
  try {
    const [behind, changed] = await Promise.all([
      gitAsync(p.dir, ["rev-list", "--count", `${meta.builtAtCommit}..HEAD`]),
      changedFiles(p.dir, meta.builtAtCommit),
    ]);
    const owner = areaIndex(meta.areas);
    const areas = new Set<string>();
    let newFiles = 0;
    for (const f of changed) {
      const a = owner(f);
      if (a) areas.add(a.slug);
      else newFiles++;
    }
    value = { ...base, behind: Number(behind), changedAreas: [...areas].sort(), newFiles };
  } catch {
    value = { ...base, missingBase: true };
  }
  staleCache.set(`${p.id}\0${p.dir}`, { key, value });
  return value;
}

function commitSubjects(root: string, n: number, pathspecs: string[] = []): string {
  try {
    return git(root, ["log", `-n${n}`, "--format=- %s", "--", ...pathspecs]);
  } catch {
    return "";
  }
}

function readme(root: string): string {
  try {
    const name = readdirSync(root).find((f) => /^readme(\.|$)/i.test(f));
    return name ? readText(join(root, name)).slice(0, 8000) : "";
  } catch {
    return "";
  }
}

function sameArea(a: Area, b: Area): boolean {
  return a.kind === b.kind && a.dir === b.dir && a.files.join("\n") === b.files.join("\n");
}

/** For a refresh: new or reshaped areas, areas with a missing note, and areas owning a changed file. */
export function areasToRebuild(oldAreas: Area[], areas: Area[], changed: Set<string>, hasNote: (slug: string) => boolean): Area[] {
  const owner = areaIndex(areas);
  return areas.filter((a) => {
    const before = oldAreas.find((o) => o.slug === a.slug);
    if (!before || !sameArea(before, a) || !hasNote(a.slug)) return true;
    return [...changed].some((f) => owner(f) === a);
  });
}

async function buildArea(p: Checkout, area: Area, files: RepoFile[]): Promise<void> {
  const list = areaFiles(area, files)
    .slice(0, 300)
    .map((f) => `${f.path} ${Math.max(1, Math.round(f.size / 1024))}`)
    .join("\n");
  const prompt = areaNotePrompt({
    projectName: p.name,
    areaTitle: area.title,
    fileList: list,
    commits: commitSubjects(p.dir, 40, areaPathspecs(area)),
  });
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await runOnce({ cwd: p.dir, systemPrompt: "You write crisp internal notes about a codebase.", codeTools: true, prompt, timeoutMs: AREA_TIMEOUT });
      writeAtomic(areaNoteFile(tutorDirOf(p), area.slug), text.trim() + "\n");
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Builds or refreshes the notes. Refresh rebuilds only areas whose files
 * changed since the last build (plus new areas), then the overview.
 */
export function startBuild(p: Checkout, opts: { full: boolean }, onDone?: () => void): BuildProgress {
  if (isBuilding(p)) return builds.get(p.id)!;
  const progress: BuildProgress = { phase: "planning", done: 0, total: 0, failed: [], full: opts.full };
  builds.set(p.id, progress);
  void runBuild(p, opts.full, progress)
    .catch((err) => {
      progress.phase = "failed";
      progress.error = (err as Error).message;
      const dir = tutorDirOf(p);
      saveMeta(dir, { ...loadMeta(dir), status: "failed", error: progress.error });
    })
    .finally(() => onDone?.());
  return progress;
}

async function runBuild(p: Checkout, fullRequested: boolean, progress: BuildProgress): Promise<void> {
  const dir = tutorDirOf(p);
  const old = loadMeta(dir);
  const head = git(p.dir, ["rev-parse", "HEAD"]);
  const files = listRepoFiles(p.dir);
  if (!files.length) throw new Error("No source files found in this repo.");

  let full = fullRequested || !old.builtAtCommit || !old.areas.length;
  let changed = new Set<string>();
  if (!full) {
    try {
      changed = new Set(await changedFiles(p.dir, old.builtAtCommit!));
    } catch {
      full = true; // old base commit no longer exists (rebased away)
    }
  }
  // A refresh keeps the existing plan so unrelated areas never reshuffle; only a full scan re-plans.
  const areas = (!full && refreshPlan(old.areas, files)) || planAreas(files);
  progress.full = full;

  const todo = full ? areas : areasToRebuild(old.areas, areas, changed, (slug) => existsSync(areaNoteFile(dir, slug)));

  saveMeta(dir, { ...old, status: "building", areas: old.areas.length ? old.areas : areas });
  progress.phase = "areas";
  progress.total = todo.length;

  await mapLimit(todo, CONCURRENCY, async (area) => {
    try {
      await buildArea(p, area, files);
    } catch {
      progress.failed.push(area.title);
    }
    progress.done++;
  });

  // Notes for areas that no longer exist are removed.
  const keep = new Set(areas.map((a) => `${a.slug}.md`));
  for (const f of readdirSync(join(dir, "notes", "areas"))) if (!keep.has(f)) rmSync(join(dir, "notes", "areas", f));

  const present = areas.filter((a) => existsSync(areaNoteFile(dir, a.slug)));
  if (!present.length) throw new Error("Couldn't write any area notes. Check that `claude` works in a terminal.");

  progress.phase = "overview";
  const areaNotes = present.map((a) => `## ${a.slug} (${a.title})\n${readText(areaNoteFile(dir, a.slug)).trim()}`).join("\n\n");
  const overview = await runOnce({
    cwd: p.dir,
    systemPrompt: "You write crisp internal notes about a codebase.",
    prompt: overviewPrompt({ projectName: p.name, readme: readme(p.dir), areaNotes, commits: commitSubjects(p.dir, 60) }),
    timeoutMs: OVERVIEW_TIMEOUT,
  });
  writeAtomic(overviewFile(dir), overview.trim() + "\n");

  saveMeta(dir, {
    version: 1,
    status: "ready",
    builtAtCommit: head,
    builtFrom: p.branch,
    builtAt: new Date().toISOString(),
    areas,
    failedAreas: progress.failed,
  });
  progress.phase = "done";
}

// ---------- loading notes for answers ----------

export interface NoteDoc {
  slug: string;
  title: string;
  text: string;
}

export function loadNotes(p: Project): { overview: string; areas: NoteDoc[] } {
  const dir = tutorDirOf(p);
  const meta = loadMeta(dir);
  return {
    overview: readText(overviewFile(dir)).trim(),
    areas: meta.areas
      .map((a) => ({ slug: a.slug, title: a.title, text: readText(areaNoteFile(dir, a.slug)).trim() }))
      .filter((n) => n.text),
  };
}

export function notesReady(p: Project): boolean {
  const meta = loadMeta(tutorDirOf(p));
  return Boolean(meta.builtAtCommit) && existsSync(overviewFile(tutorDirOf(p)));
}

export interface NotesForPrompt {
  systemBlock: string;
  /** Extra notes to attach to a question (empty when all notes are in the system prompt). */
  perQuestion(question: string): string;
  /** Notes about the areas a question touches (for the code checker). */
  relevant(question: string): string;
}

const fmt = (n: NoteDoc) => `## ${n.slug} (${n.title})\n${n.text}`;

export function notesForPrompt(p: Project): NotesForPrompt {
  const { overview, areas } = loadNotes(p);
  const all = [`# Overview\n${overview}`, ...areas.map(fmt)].join("\n\n");
  const relevant = (q: string) => topNotes(q, areas, 3).map(fmt).join("\n\n");
  if (all.length <= ALL_NOTES_BUDGET) {
    return { systemBlock: all, perQuestion: () => "", relevant };
  }
  const index = areas.map((n) => `- ${n.slug}: ${n.text.split("\n")[0].slice(0, 160)}`).join("\n");
  return {
    systemBlock: `# Overview\n${overview}\n\n# Area index (full notes for relevant areas arrive with each question)\n${index}`,
    perQuestion: (q) => {
      const r = relevant(q);
      return r ? `<relevant-notes>\n${r}\n</relevant-notes>` : "";
    },
    relevant,
  };
}

// ---------- keyword retrieval (local, no AI call) ----------

const STOP = new Set(
  ("the and for with that this what how does when where which who why are was were will would can could should " +
    "into from about there their them they then than have has had not but you your our out its it's get got does " +
    "doing done just like also any all some more most very much many make made use used using work works way thing " +
    "things tell explain happen happens show code file files system").split(" "),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((t) => !STOP.has(t));
}

/** Top-n notes for a question by tf-idf, with a boost for matches in the area's name. */
export function topNotes(question: string, notes: NoteDoc[], n: number): NoteDoc[] {
  const q = [...new Set(tokenize(question))];
  if (!q.length || !notes.length) return [];
  const docs = notes.map((d) => {
    const counts = new Map<string, number>();
    for (const t of tokenize(d.text)) counts.set(t, (counts.get(t) ?? 0) + 1);
    return { d, counts, name: new Set(tokenize(`${d.slug} ${d.title}`.replace(/[-/]/g, " "))) };
  });
  const scored = docs.map(({ d, counts, name }) => {
    let score = 0;
    for (const t of q) {
      const df = docs.filter((x) => x.counts.has(t) || x.name.has(t)).length;
      if (!df) continue;
      const idf = Math.log(1 + notes.length / df);
      score += idf * Math.log(1 + (counts.get(t) ?? 0));
      if (name.has(t)) score += idf * 3;
    }
    return { d, score };
  });
  return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, n).map((s) => s.d);
}
