import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXCLUDE_LINE, ensureExcluded, initProjectDir, listWorktrees, repoName, resolveRepo } from "../src/paths.ts";
import { addProject, checkoutOf, homeCheckout, listProjects, removeProject, tutorDirOf, worktreesOf } from "../src/registry.ts";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function tempRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tutor-test-")));
  sh(dir, "init", "-q");
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return dir;
}

test("resolveRepo finds root and .tutor dir", () => {
  const dir = tempRepo();
  const r = resolveRepo(dir);
  assert.equal(r.root, dir);
  assert.equal(r.home, dir);
  assert.equal(r.bare, false);
  assert.equal(r.tutorDir, join(dir, ".tutor"));
});

test("resolveRepo refuses non-git folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "tutor-nogit-"));
  assert.throws(() => resolveRepo(dir), /not inside a git repo/);
});

test("exclude line is added once and hides .tutor without touching .gitignore", () => {
  const dir = tempRepo();
  const r = resolveRepo(dir);
  assert.equal(ensureExcluded(r.commonDir), true);
  assert.equal(ensureExcluded(r.commonDir), false);
  const exclude = readFileSync(join(r.commonDir, "info", "exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((l) => l === EXCLUDE_LINE).length, 1);
  initProjectDir(r.tutorDir);
  writeFileSync(join(r.tutorDir, "notes", "x.md"), "note");
  assert.equal(existsSync(join(dir, ".gitignore")), false);
  assert.equal(sh(dir, "status", "--porcelain"), "");
});

test("linked worktree shares the main repo's .tutor", () => {
  const dir = tempRepo();
  const wt = join(realpathSync(mkdtempSync(join(tmpdir(), "tutor-wt-"))), "wt");
  sh(dir, "worktree", "add", "-q", wt);
  const r = resolveRepo(wt);
  assert.equal(r.root, wt);
  assert.equal(r.home, dir);
  assert.equal(r.tutorDir, join(dir, ".tutor"));
});

test("worktrees of a bare repo keep memory in the git folder, not in a worktree", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tutor-bare-")));
  const src = tempRepo();
  sh(base, "clone", "-q", "--bare", src, join(base, "app", ".bare"));
  const bareDir = join(base, "app", ".bare");
  sh(bareDir, "worktree", "add", "-q", join(base, "app", "feat"));
  const r = resolveRepo(join(base, "app", "feat"));
  assert.equal(r.bare, true);
  assert.equal(r.root, join(base, "app", "feat"));
  assert.equal(r.home, bareDir);
  assert.equal(r.tutorDir, join(bareDir, "tutor"));
  assert.equal(repoName(r.home), "app");
  // Same answer from inside the git folder itself, where there is no checkout.
  const inside = resolveRepo(bareDir);
  assert.equal(inside.root, null);
  assert.equal(inside.home, bareDir);
  const { bare, worktrees } = listWorktrees(bareDir);
  assert.equal(bare, true);
  assert.deepEqual(worktrees.map((w) => w.path), [join(base, "app", "feat")]);
  assert.equal(worktrees[0].main, false);
});

test("checkouts: pick a worktree, fall back to the main one when it is gone", () => {
  process.env.TUTOR_HOME = mkdtempSync(join(tmpdir(), "tutor-home-"));
  const dir = tempRepo();
  const wt = join(realpathSync(mkdtempSync(join(tmpdir(), "tutor-wt-"))), "wt");
  sh(dir, "worktree", "add", "-q", "-b", "feat/x", wt);
  const p = addProject(resolveRepo(wt));
  assert.equal(p.root, dir);
  assert.equal(addProject(resolveRepo(dir)).id, p.id); // one project for all worktrees
  assert.equal(tutorDirOf(p), join(dir, ".tutor"));
  const wts = worktreesOf(p);
  assert.deepEqual(wts.map((w) => [w.path, w.branch, w.main]), [[dir, sh(dir, "branch", "--show-current"), true], [wt, "feat/x", false]]);
  assert.equal(checkoutOf(p, wt)?.dir, wt);
  assert.equal(checkoutOf(p, wt)?.branch, "feat/x");
  assert.equal(checkoutOf(p)?.dir, dir);
  sh(dir, "worktree", "remove", wt);
  assert.equal(checkoutOf(p, wt)?.dir, dir);
});

test("registry is idempotent and removable", () => {
  process.env.TUTOR_HOME = mkdtempSync(join(tmpdir(), "tutor-home-"));
  const repo = { home: "/x/my-app", bare: false, tutorDir: "/x/my-app/.tutor" };
  const a = addProject(repo);
  const b = addProject(repo);
  assert.equal(a.id, b.id);
  assert.equal(listProjects().length, 1);
  assert.match(a.id, /^my-app-[0-9a-f]{6}$/);
  assert.equal(removeProject(a.id), true);
  assert.equal(listProjects().length, 0);
});

test("notes home: a bare repo builds from the worktree on its default branch, not the latest one used", () => {
  process.env.TUTOR_HOME = mkdtempSync(join(tmpdir(), "tutor-home-"));
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tutor-bare-")));
  const src = tempRepo();
  const bareDir = join(base, "app.git");
  sh(base, "clone", "-q", "--bare", src, bareDir);
  const def = sh(bareDir, "symbolic-ref", "--short", "HEAD");
  sh(bareDir, "worktree", "add", "-q", join(base, "def"), def);
  sh(bareDir, "worktree", "add", "-q", "-b", "feat/y", join(base, "feat"));
  sh(join(base, "feat"), "commit", "-q", "--allow-empty", "-m", "newer activity");
  const p = addProject(resolveRepo(join(base, "feat")));
  assert.equal(homeCheckout(p)?.dir, join(base, "def"));
  assert.equal(checkoutOf(p)?.dir, join(base, "def"));
  assert.equal(checkoutOf(p, join(base, "feat"))?.branch, "feat/y");
});
