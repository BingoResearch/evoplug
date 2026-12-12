import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// Host adapter entrypoints touch local runtime state during a verification run.
// Only the exact repository-relative path mutated by the OpenCode runtime is
// excluded; other lock files (including different basenames in the same
// directory) remain part of the source snapshot so real source changes stay
// detectable.
const EXCLUDED_SOURCE_FILES = new Set([
  "adapters/opencode/.evoplug.runtime.lock"
]);

const SOURCE_DIRECTORIES = Object.freeze([
  "apps",
  "adapters",
  "packages",
  "schemas",
  "migrations",
  "scripts",
  "tools",
  "tests"
]);

const EXCLUDED_DIRECTORIES = Object.freeze([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  ".vitest",
  ".tools",
  "artifacts"
]);

const EXCLUDED_DIRECTORY_SET = new Set(EXCLUDED_DIRECTORIES);

// Python writes these next to source when a module is imported. They are
// generated caches, not product source, so the source scan ignores them. This
// set is deliberately separate from EXCLUDED_DIRECTORIES: output-overlap
// safety must not start accepting new output locations.
const GENERATED_SOURCE_DIRECTORIES = new Set(["__pycache__"]);

const ROOT_FILES = Object.freeze([
  "README.md",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".node-version",
  "tsconfig.base.json",
  "tsconfig.build.json",
  "vitest.config.ts"
]);

// Documentation Markdown is scanned at any depth under these roots. Root-level
// HANDOFF notes are intentionally out of scope: the supported snapshot claim is
// the product source tree, README.md, and docs/**/*.md.
const DOCUMENT_DIRECTORIES = Object.freeze(["docs"]);

// The repository root `release/` directory is an established CLI output
// location. It is gitignored and is not scanned by the source snapshot. Allow
// only this exact root segment; a nested `apps/release` remains source code.
// Realpath normalization runs before this check, so `release` symlinked into a
// source or docs directory is still rejected.
const ROOT_OUTPUT_DIRECTORIES = Object.freeze(["release"]);

/**
 * Hash the product source tree. Pure apart from reading the filesystem: the
 * same inputs produce byte-identical manifests, preserving the established
 * source snapshot algorithm.
 */
export function sourceSnapshot(root, { output = null } = {}) {
  const files = {};
  const isOutput = (path) =>
    output !== null && (path === output || path.startsWith(`${output}${sep}`));
  function visit(path, includeMarkdown = false) {
    if (isOutput(path) || !existsSync(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      const relativePath = relative(root, child).split(sep).join("/");
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORY_SET.has(entry.name) && !GENERATED_SOURCE_DIRECTORIES.has(entry.name)) {
          visit(child, includeMarkdown);
        }
      } else if (
        entry.isFile() &&
        !entry.name.endsWith(".tsbuildinfo") &&
        !entry.name.endsWith(".pyc") &&
        !entry.name.endsWith(".pyo") &&
        (includeMarkdown || !entry.name.endsWith(".md"))
      ) {
        if (isOutput(child) || EXCLUDED_SOURCE_FILES.has(relativePath)) continue;
        files[relativePath] = createHash("sha256").update(readFileSync(child)).digest("hex");
      }
    }
  }
  function visitMarkdown(path) {
    if (isOutput(path) || !existsSync(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      const relativePath = relative(root, child).split(sep).join("/");
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORY_SET.has(entry.name) && !GENERATED_SOURCE_DIRECTORIES.has(entry.name)) {
          visitMarkdown(child);
        }
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        if (isOutput(child) || EXCLUDED_SOURCE_FILES.has(relativePath)) continue;
        files[relativePath] = createHash("sha256").update(readFileSync(child)).digest("hex");
      }
    }
  }
  for (const directory of SOURCE_DIRECTORIES) visit(resolve(root, directory));
  for (const directory of DOCUMENT_DIRECTORIES) visitMarkdown(resolve(root, directory));
  for (const name of ROOT_FILES) {
    const path = resolve(root, name);
    if (existsSync(path)) files[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  const sorted = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b, "en"))
  );
  return {
    sha256: `sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`,
    files: sorted
  };
}

/** Resolve a path whose trailing segments may not exist yet. Pure read. */
export function realpathAllowingMissing(path) {
  const tail = [];
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return tail.length === 0 ? base : join(base, ...tail);
}

function isWithin(parent, child) {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Fail-closed check for an output directory before any mkdir or cleanup.
 *
 * Overlap means the output would shadow or sit inside the scanned source tree,
 * or would replace the root/an ancestor/a regular file. The output may be
 * absent; the nearest existing ancestor is resolved through realpath so parent
 * symlink aliases cannot smuggle it into the source tree. A path inside an
 * explicitly excluded directory (artifacts, dist, node_modules, .vitest, ...),
 * the repository root release directory, or outside the repository is not an
 * overlap. This function only reads.
 */
export function outputOverlapsSourceTree(root, output) {
  const rootReal = realpathSync(resolve(root));
  const outputAbsolute = resolve(output);
  if (existsSync(outputAbsolute) && !statSync(outputAbsolute).isDirectory()) {
    return { overlap: true, reason: "output_is_file" };
  }
  const outputReal = realpathAllowingMissing(outputAbsolute);
  if (outputReal === rootReal) {
    return { overlap: true, reason: "output_is_root" };
  }
  if (isWithin(outputReal, rootReal)) {
    return { overlap: true, reason: "output_is_ancestor_of_root" };
  }
  const relativePath = relative(rootReal, outputReal);
  if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return { overlap: false, reason: null };
  }
  const segments = relativePath.split(sep);
  if (segments.some((segment) => EXCLUDED_DIRECTORY_SET.has(segment))) {
    return { overlap: false, reason: null };
  }
  if (ROOT_OUTPUT_DIRECTORIES.includes(segments[0])) {
    return { overlap: false, reason: null };
  }
  if (SOURCE_DIRECTORIES.includes(segments[0])) {
    return { overlap: true, reason: "output_inside_source_tree" };
  }
  if (DOCUMENT_DIRECTORIES.includes(segments[0])) {
    return { overlap: true, reason: "output_inside_docs" };
  }
  return { overlap: true, reason: "output_inside_repository" };
}

export {
  DOCUMENT_DIRECTORIES,
  EXCLUDED_DIRECTORIES,
  ROOT_FILES,
  SOURCE_DIRECTORIES
};
