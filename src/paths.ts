import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ensureDir, git, readText, writeAtomic } from "./util.ts";

export class NotGitRepoError extends Error {
  constructor(path: string) {
    super(`${path} is not inside a git repo. tutor works inside git repos (run "git init" first).`);
  }
}

export interface RepoPaths {
  /** Top of the checkout the user is in; null when they are inside a bare repo's git folder. */
  root: string | null;
  /**
   * Where the repo lives for good: the main checkout, or the git folder itself
   * for a bare repo (whose checkouts are all linked worktrees that come and go).
   */
  home: string;
  bare: boolean;
  /** The shared git dir (".git" of the main checkout, or the bare repo). */
  commonDir: string;
  /** Notes and memory, shared by every worktree of the repo. */
  tutorDir: string;
}

export interface Worktree {
  path: string;
  /** Short branch name; null when detached. */
  branch: string | null;
  head: string;
  /** The main checkout (never true in a bare repo). */
  main: boolean;
  /** Last git activity in it (commit, checkout, stage), in ms; 0 when unknown. */
  active: number;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Every checkout of the repo that still exists on disk (the bare entry itself is left out). */
export function listWorktrees(repoDir: string): { bare: boolean; worktrees: Worktree[] } {
  const out = git(repoDir, ["worktree", "list", "--porcelain", "-z"]);
  let bare = false;
  const worktrees: Worktree[] = [];
  out.split("\0\0").forEach((record, i) => {
    const fields = record.split("\0").filter(Boolean);
    const get = (k: string) => fields.find((f) => f === k || f.startsWith(`${k} `))?.slice(k.length + 1);
    const path = get("worktree");
    if (!path) return;
    if (fields.includes("bare")) {
      bare = true;
      return;
    }
    if (get("prunable") !== undefined || !existsSync(path)) return;
    const ref = get("branch");
    worktrees.push({
      path: real(path),
      branch: ref ? ref.replace(/^refs\/heads\//, "") : null,
      head: (get("HEAD") ?? "").slice(0, 7),
      main: i === 0,
      active: lastActivity(path),
    });
  });
  // Main checkout first, then the most recently used.
  worktrees.sort((a, b) => Number(b.main) - Number(a.main) || b.active - a.active);
  return { bare, worktrees };
}

/** Newest change to a checkout's own git state: its reflog, HEAD or index. */
function lastActivity(path: string): number {
  // A linked worktree's ".git" is a file naming its private git dir.
  const link = readText(join(path, ".git")).match(/^gitdir: (.+)$/m)?.[1].trim();
  const gitDir = link ? resolve(path, link) : join(path, ".git");
  let newest = 0;
  for (const f of ["logs/HEAD", "HEAD", "index"]) {
    try {
      newest = Math.max(newest, statSync(join(gitDir, f)).mtimeMs);
    } catch {}
  }
  return newest;
}

export function resolveRepo(start: string): RepoPaths {
  const from = resolve(start);
  let common: string;
  try {
    common = git(from, ["rev-parse", "--git-common-dir"]);
  } catch {
    throw new NotGitRepoError(from);
  }
  const commonDir = real(isAbsolute(common) ? common : resolve(from, common));
  let root: string | null = null;
  try {
    root = real(git(from, ["rev-parse", "--show-toplevel"])) || null;
  } catch {} // inside a git folder: no checkout here
  const { bare, worktrees } = listWorktrees(commonDir);
  const home = bare ? commonDir : worktrees.find((w) => w.main)?.path ?? root ?? dirname(commonDir);
  return { root, home, bare, commonDir, tutorDir: bare ? join(commonDir, "tutor") : join(home, ".tutor") };
}

/** "my-app" for /code/my-app, /code/my-app.git and /code/my-app/.bare alike. */
export function repoName(home: string): string {
  const n = basename(home).replace(/\.git$/, "");
  return n && !n.startsWith(".") ? n : basename(dirname(home));
}


export const EXCLUDE_LINE = "/.tutor/";

/** Hides .tutor from git through the repo's private exclude file (never committed). */
export function ensureExcluded(commonDir: string): boolean {
  const file = join(commonDir, "info", "exclude");
  const current = readText(file);
  if (current.split(/\r?\n/).some((l) => l.trim() === EXCLUDE_LINE || l.trim() === ".tutor/" || l.trim() === ".tutor")) {
    return false;
  }
  const sep = current === "" || current.endsWith("\n") ? "" : "\n";
  writeAtomic(file, `${current}${sep}# tutor: local codebase notes\n${EXCLUDE_LINE}\n`);
  return true;
}

export function initProjectDir(tutorDir: string): void {
  ensureDir(join(tutorDir, "notes", "areas"));
  for (const f of ["rules.md", "facts.md"]) {
    const p = join(tutorDir, f);
    if (!existsSync(p)) writeAtomic(p, "");
  }
}
