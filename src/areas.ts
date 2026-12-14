import { statSync } from "node:fs";
import { join } from "node:path";
import { git, slugify } from "./util.ts";

export interface RepoFile {
  path: string;
  size: number;
}

/**
 * A slice of the repo that gets one note. `dir` areas own everything under a
 * folder prefix; `files` areas own an explicit list (a folder's loose files).
 */
export interface Area {
  slug: string;
  title: string;
  kind: "dir" | "files";
  /** Folder prefix ending in "/" ("" = repo root) for dir areas. */
  dir: string;
  /** Explicit files for files areas. */
  files: string[];
  bytes: number;
}

export interface PlanOptions {
  maxBytes: number;
  minBytes: number;
  maxAreas: number;
}

export const DEFAULT_PLAN: PlanOptions = { maxBytes: 1_200_000, minBytes: 15_000, maxAreas: 80 };

const LOCKFILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "Cargo.lock",
  "poetry.lock", "Gemfile.lock", "composer.lock", "go.sum", "uv.lock", "Pipfile.lock",
]);
const BINARY_EXT = new Set(
  ("png jpg jpeg gif webp ico svg pdf zip gz tgz tar xz bz2 7z rar mp3 mp4 wav ogg flac mov avi webm " +
    "woff woff2 ttf otf eot jar class so dylib dll exe bin o a lib pyc glb gltf fbx obj blend psd ai sketch " +
    "db sqlite sqlite3 parquet npy pkl h5 onnx pt ckpt dmg iso wasm").split(" "),
);
const NOISE_DIRS = new Set(["node_modules", "vendor", "dist", "build", ".next", "__snapshots__", ".tutor", "coverage"]);

export function isNoise(path: string): boolean {
  const parts = path.split("/");
  const name = parts[parts.length - 1];
  if (LOCKFILES.has(name)) return true;
  if (parts.slice(0, -1).some((p) => NOISE_DIRS.has(p))) return true;
  if (/\.min\.(js|css)$/.test(name) || name.endsWith(".map")) return true;
  const dot = name.lastIndexOf(".");
  return dot > 0 && BINARY_EXT.has(name.slice(dot + 1).toLowerCase());
}

/** Tracked, non-noise files with their sizes. */
export function listRepoFiles(root: string): RepoFile[] {
  const out: RepoFile[] = [];
  for (const path of git(root, ["ls-files", "-z"]).split("\0")) {
    if (!path || isNoise(path)) continue;
    try {
      const st = statSync(join(root, path));
      if (st.isFile()) out.push({ path, size: st.size });
    } catch {
      // deleted in the working tree but still tracked: skip
    }
  }
  return out;
}

interface DirNode {
  name: string;
  prefix: string;
  bytes: number;
  files: RepoFile[];
  dirs: Map<string, DirNode>;
}

function buildTree(files: RepoFile[]): DirNode {
  const root: DirNode = { name: "", prefix: "", bytes: 0, files: [], dirs: new Map() };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    node.bytes += f.size;
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { name: part, prefix: `${node.prefix}${part}/`, bytes: 0, files: [], dirs: new Map() };
        node.dirs.set(part, child);
      }
      child.bytes += f.size;
      node = child;
    }
    node.files.push(f);
  }
  return root;
}

function dirTitle(prefix: string): string {
  return prefix === "" ? "Whole repo" : prefix.replace(/\/$/, "");
}

/** Splits the repo into areas small enough for one careful read each. */
export function planAreas(files: RepoFile[], opts: PlanOptions = DEFAULT_PLAN): Area[] {
  const tree = buildTree(files);
  const areas: Area[] = [];

  function visit(node: DirNode): void {
    if (node.bytes <= opts.maxBytes || node.dirs.size === 0) {
      areas.push({ slug: "", title: dirTitle(node.prefix), kind: "dir", dir: node.prefix, files: [], bytes: node.bytes });
      return;
    }
    const loose = [...node.files];
    for (const child of [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (child.bytes < opts.minBytes) {
        // Too small for its own note: folded into the parent's loose files.
        loose.push(...collect(child));
      } else {
        visit(child);
      }
    }
    if (loose.length) {
      const bytes = loose.reduce((s, f) => s + f.size, 0);
      areas.push({
        slug: "",
        title: `${node.prefix === "" ? "Repo root" : dirTitle(node.prefix)} (top files)`,
        kind: "files",
        dir: node.prefix,
        files: loose.map((f) => f.path).sort(),
        bytes,
      });
    }
  }
  visit(tree);

  // Too many areas: fold the smallest into its closest neighbour by folder.
  while (areas.length > opts.maxAreas) {
    areas.sort((a, b) => a.bytes - b.bytes);
    const small = areas.shift()!;
    const parentPrefix = small.dir.replace(/[^/]+\/$/, "");
    const target =
      areas.find((a) => a.kind === "files" && a.dir === parentPrefix) ??
      areas.find((a) => small.dir.startsWith(a.dir) && a.kind === "files") ??
      areas[0];
    const smallFiles = small.kind === "files" ? small.files : files.filter((f) => f.path.startsWith(small.dir)).map((f) => f.path);
    if (target.kind === "dir") {
      target.kind = "files";
      target.files = files.filter((f) => f.path.startsWith(target.dir)).map((f) => f.path);
    }
    target.files = [...target.files, ...smallFiles].sort();
    target.bytes += small.bytes;
  }

  const used = new Set<string>();
  for (const a of areas.sort((x, y) => x.title.localeCompare(y.title))) {
    let slug = areas.length === 1 && a.dir === "" ? "whole-repo" : slugify(a.title);
    for (let i = 2; used.has(slug); i++) slug = `${slugify(a.title)}-${i}`;
    used.add(slug);
    a.slug = slug;
  }
  return areas;
}

function collect(node: DirNode): RepoFile[] {
  return [...node.files, ...[...node.dirs.values()].flatMap(collect)];
}

/**
 * Finds the area that owns a file: an explicit file list first, then the
 * longest folder prefix of a dir area, then (for files the plan has never
 * seen) the closest folder's top-files area.
 */
export function areaIndex(areas: Area[]): (path: string) => Area | undefined {
  const explicit = new Map<string, Area>();
  for (const a of areas) if (a.kind === "files") for (const f of a.files) explicit.set(f, a);
  const byPrefix = [...areas].sort((a, b) => b.dir.length - a.dir.length);
  return (path) =>
    explicit.get(path) ??
    byPrefix.find((a) => a.kind === "dir" && path.startsWith(a.dir)) ??
    byPrefix.find((a) => a.kind === "files" && path.startsWith(a.dir));
}

export function areaOf(path: string, areas: Area[]): Area | undefined {
  return areaIndex(areas)(path);
}

/**
 * Keeps an existing plan for a refresh, so one edited file never reshuffles
 * other areas: deleted files drop out, new files join their owning area.
 * Returns null when a new file has no owner (then the caller re-plans).
 */
export function refreshPlan(old: Area[], files: RepoFile[], maxBytes = DEFAULT_PLAN.maxBytes): Area[] | null {
  const sizes = new Map(files.map((f) => [f.path, f.size]));
  const areas = old.map((a) => ({ ...a, files: a.files.filter((f) => sizes.has(f)), bytes: 0 }));
  const known = new Set(areas.flatMap((a) => a.files));
  const find = areaIndex(areas);
  for (const f of files) {
    const owner = find(f.path);
    if (!owner) return null;
    if (owner.kind === "files" && !known.has(f.path)) {
      // A top-files area only takes new loose files of its own folder; a new
      // subfolder (e.g. a new top-level package) deserves its own area.
      if (f.path.slice(0, f.path.lastIndexOf("/") + 1) !== owner.dir) return null;
      owner.files.push(f.path);
      known.add(f.path);
    }
    owner.bytes += f.size;
  }
  if (areas.some((a) => a.bytes > maxBytes * 1.5)) return null; // outgrown: re-plan
  for (const a of areas) a.files.sort();
  return areas.filter((a) => a.bytes > 0);
}

/** Files of an area, largest first. */
export function areaFiles(area: Area, files: RepoFile[]): RepoFile[] {
  const own = new Set(area.files);
  const list = area.kind === "files" ? files.filter((f) => own.has(f.path)) : files.filter((f) => f.path.startsWith(area.dir));
  return list.sort((a, b) => b.size - a.size);
}

/** git pathspecs for an area (for git log). */
export function areaPathspecs(area: Area): string[] {
  if (area.kind === "dir") return [area.dir === "" ? "." : area.dir];
  return area.files.slice(0, 200);
}
