import { join } from "node:path";
import { listWorktrees, repoName, type RepoPaths, type Worktree } from "./paths.ts";
import { git, readJson, shortHash, slugify, tutorHome, writeAtomic } from "./util.ts";

/** One repo. Every worktree of it shares this entry, its notes and its memory. */
export interface Project {
  id: string;
  name: string;
  /** Where the repo lives for good: the main checkout, or the git folder of a bare repo. */
  root: string;
  bare?: boolean;
  /** Notes and memory (entries saved before worktree support have none: <root>/.tutor). */
  tutorDir?: string;
  addedAt: string;
}

/** A project seen through one of its worktrees: the code tutor reads lives in `dir`. */
export interface Checkout extends Project {
  dir: string;
  branch: string | null;
}

export const tutorDirOf = (p: Project) => p.tutorDir ?? join(p.root, ".tutor");

function registryFile(): string {
  return join(tutorHome(), "projects.json");
}

export function listProjects(): Project[] {
  return readJson<Project[]>(registryFile(), []);
}

export function getProject(id: string): Project | undefined {
  return listProjects().find((p) => p.id === id);
}

export function projectIdFor(root: string): string {
  return `${slugify(repoName(root))}-${shortHash(root)}`;
}

/** Registers a repo once; registering it again (from any of its worktrees) returns the existing entry. */
export function addProject(repo: Pick<RepoPaths, "home" | "bare" | "tutorDir">): Project {
  const all = listProjects();
  const existing = all.find((p) => p.root === repo.home);
  if (existing) return existing;
  const project: Project = {
    id: projectIdFor(repo.home),
    name: repoName(repo.home),
    root: repo.home,
    bare: repo.bare,
    tutorDir: repo.tutorDir,
    addedAt: new Date().toISOString(),
  };
  writeAtomic(registryFile(), JSON.stringify([...all, project], null, 2) + "\n");
  return project;
}

export function removeProject(id: string): boolean {
  const all = listProjects();
  const left = all.filter((p) => p.id !== id);
  if (left.length === all.length) return false;
  writeAtomic(registryFile(), JSON.stringify(left, null, 2) + "\n");
  return true;
}

/** The repo's live worktrees; empty when the repo itself is gone. */
export function worktreesOf(p: Project): Worktree[] {
  try {
    return listWorktrees(p.root).worktrees;
  } catch {
    return [];
  }
}

/** The branch a bare repo's HEAD names (its default branch), if any. */
function defaultBranch(p: Project): string | undefined {
  try {
    return git(p.root, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    return undefined;
  }
}

/**
 * The repo's home checkout: the main one, or for a bare repo the worktree on
 * its default branch (else any). The shared notes are always built from here.
 */
export function homeCheckout(p: Project, worktrees = worktreesOf(p)): Checkout | undefined {
  const w = worktrees.find((x) => x.main) ?? (p.bare ? worktrees.find((x) => x.branch === defaultBranch(p)) : undefined) ?? worktrees[0];
  return w && { ...p, dir: w.path, branch: w.branch };
}

/** The checkout to work in: the worktree at `dir` if it still exists, else the home checkout. Undefined if none is left. */
export function checkoutOf(p: Project, dir?: string, worktrees = worktreesOf(p)): Checkout | undefined {
  const w = dir ? worktrees.find((x) => x.path === dir) : undefined;
  return w ? { ...p, dir: w.path, branch: w.branch } : homeCheckout(p, worktrees);
}
