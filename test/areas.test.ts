import { test } from "node:test";
import assert from "node:assert/strict";
import { areaOf, isNoise, planAreas, type RepoFile } from "../src/areas.ts";

const opts = { maxBytes: 1000, minBytes: 100, maxAreas: 80 };
const f = (path: string, size: number): RepoFile => ({ path, size });

test("noise filter", () => {
  assert.equal(isNoise("package-lock.json"), true);
  assert.equal(isNoise("web/logo.png"), true);
  assert.equal(isNoise("node_modules/x/index.js"), true);
  assert.equal(isNoise("app.min.js"), true);
  assert.equal(isNoise("src/app.ts"), false);
});

test("small repo is one area", () => {
  const areas = planAreas([f("a.ts", 100), f("src/b.ts", 200)], opts);
  assert.equal(areas.length, 1);
  assert.equal(areas[0].slug, "whole-repo");
});

test("large repo splits by folder, tiny folders fold into top files", () => {
  const files = [
    f("README.md", 50),
    f("src/api/a.ts", 600),
    f("src/api/b.ts", 300),
    f("src/ui/c.ts", 700),
    f("src/tiny/d.ts", 10),
    f("src/index.ts", 50),
    f("docs/x.md", 20),
  ];
  const areas = planAreas(files, opts);
  const titles = areas.map((a) => a.title).sort();
  assert.deepEqual(titles, ["Repo root (top files)", "src (top files)", "src/api", "src/ui"]);
  const srcTop = areas.find((a) => a.title === "src (top files)")!;
  assert.deepEqual(srcTop.files, ["src/index.ts", "src/tiny/d.ts"]);
  assert.equal(areaOf("src/api/a.ts", areas)!.title, "src/api");
  assert.equal(areaOf("src/tiny/d.ts", areas)!.title, "src (top files)");
  assert.equal(areaOf("docs/x.md", areas)!.title, "Repo root (top files)");
  assert.equal(new Set(areas.map((a) => a.slug)).size, areas.length);
});

test("max areas is respected and every file keeps an owner", () => {
  const files: RepoFile[] = [];
  for (let i = 0; i < 30; i++) files.push(f(`pkg/m${i}/x.ts`, 500 + i));
  const areas = planAreas(files, { ...opts, maxAreas: 10 });
  assert.ok(areas.length <= 10, `got ${areas.length}`);
  for (const file of files) assert.ok(areaOf(file.path, areas), `no owner for ${file.path}`);
  const total = areas.reduce((s, a) => s + a.bytes, 0);
  assert.equal(total, files.reduce((s, x) => s + x.size, 0));
});

test("refresh rebuilds only changed, new or reshaped areas", async () => {
  const { areasToRebuild } = await import("../src/notes.ts");
  const files = [f("src/api/a.ts", 600), f("src/api/b.ts", 300), f("src/ui/c.ts", 700), f("lib/d.ts", 900)];
  const before = planAreas(files, opts);
  const after = planAreas([...files, f("tools/e.ts", 400)], opts);
  const pick = (changed: string[], hasNote = () => true) =>
    areasToRebuild(before, after, new Set(changed), hasNote).map((a) => a.title).sort();
  assert.deepEqual(pick(["src/ui/c.ts"]), ["src/ui", "tools"]);
  assert.deepEqual(pick([]), ["tools"]);
  assert.deepEqual(pick([], (s) => s !== "lib"), ["lib", "tools"]);
});

test("refresh keeps the plan: new files join their owner, nothing reshuffles", async () => {
  const { refreshPlan } = await import("../src/areas.ts");
  const files = [f("README.md", 50), f("src/api/a.ts", 600), f("src/api/b.ts", 300), f("src/ui/c.ts", 700), f("src/index.ts", 50)];
  const before = planAreas(files, opts);
  const after = refreshPlan(before, [...files.filter((x) => x.path !== "src/api/b.ts"), f("src/new.ts", 30), f("src/api/z.ts", 999)])!;
  assert.deepEqual(after.map((a) => a.slug), before.map((a) => a.slug));
  assert.deepEqual(after.find((a) => a.title === "src (top files)")!.files, ["src/index.ts", "src/new.ts"]);
  assert.equal(after.find((a) => a.title === "src/api")!.bytes, 600 + 999);
  assert.equal(refreshPlan(planAreas([f("src/api/a.ts", 2000), f("src/ui/c.ts", 2000)], opts), [f("docs/x.md", 10)]), null);
});

test("refresh re-plans when a new folder appears beside root files", async () => {
  const { refreshPlan } = await import("../src/areas.ts");
  const files = [f("README.md", 50), f("package.json", 40), f("src/api/a.ts", 600), f("src/ui/c.ts", 700)];
  const before = planAreas(files, opts);
  assert.ok(before.some((a) => a.title === "Repo root (top files)"));
  assert.equal(refreshPlan(before, [...files, f("newsvc/x.ts", 500)], opts.maxBytes), null);
  assert.ok(refreshPlan(before, [...files, f("LICENSE", 30)], opts.maxBytes));
  assert.equal(refreshPlan(before, [...files, f("src/api/huge.ts", 2000)], opts.maxBytes), null);
});
