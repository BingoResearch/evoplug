/**
 * Read-only workspace port for W4 targeted evidence supplementation
 * (add_task.md W4, D2).
 *
 * The port is deliberately small and fail-closed:
 *
 *   - a path is admitted only when it resolves inside an approved root that
 *     the HOST activation flow already registered; the kernel never searches
 *     for or invents a root;
 *   - every component is inspected with `lstat`; a symlink anywhere in the
 *     path is a denial, and `O_NOFOLLOW` protects the final open;
 *   - `.env*`, credential material and `.git` internals are denied by name
 *     before any file descriptor is opened;
 *   - one read is capped at 1 MiB, and the cap is clamped here, never raised
 *     by the caller;
 *   - the file identity and version are compared before and after the open
 *     and after the read, so a swapped or rewritten path yields
 *     `E_WORKSPACE_CHANGED` instead of bytes;
 *   - binary payloads are returned as bytes with `text=null`; the port never
 *     decodes or indexes binary content;
 *   - absolute paths never appear in an error envelope, a hash or a record.
 *     Callers receive `root_id` + `path_rel`; `path` is only ever a call-stack
 *     value.
 *
 * The port owns no policy about what an observation means. Observed bytes are
 * not verified facts; `evidence-supplement.ts` is responsible for keeping them
 * out of the hard-fact decision gate.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  isAbsolute,
  join,
  normalize as normalizePath,
  posix as posixPath,
  relative as relativePath,
  resolve as resolvePath
} from "node:path";

import type {
  ErrorCategory,
  ErrorDetails,
  ErrorEnvelope,
  Hash,
  Result,
  RootIdentityPin
} from "@evoplug/core";
import { err, hashBytes, makeErrorEnvelope, ok } from "@evoplug/core";
import type { SqliteConnection } from "@evoplug/storage";

import type { RootRegistry } from "./root-registry.js";

/** Default and hard maximum for one `read` call. */
export const WORKSPACE_READ_MAX_BYTES = 1_048_576;

/** Default and hard maximum number of entries one `list` call may return. */
const WORKSPACE_LIST_MAX_ENTRIES = 200;
const WORKSPACE_LIST_ABSOLUTE_MAX_ENTRIES = 1_000;

/** Default hard ceiling for one call when the caller supplies no deadline. */
const DEFAULT_CALL_DEADLINE_MS = 2_000;

/** One approved directory, as observed by the HOST activation flow. */
export interface WorkspaceReadRoot {
  readonly root_id: string;
  /**
   * Absolute approved directory. Call-stack only: never persisted, hashed,
   * logged or echoed in an error.
   */
  readonly path: string;
  /**
   * Live root identity registered by the HOST activation flow. Production
   * roots built from the root registry always carry it; older manual callers
   * may omit it and keep the path-only behavior.
   */
  readonly identity_pin?: RootIdentityPin;
}

interface WorkspaceReadPortDeps {
  /**
   * Current approved roots. A function keeps the port correct when the HOST
   * registers a root after the port was constructed. An empty list is a
   * normal state: the port stays unavailable and supplementation falls back
   * to retrievable HOST attachments.
   */
  readonly roots: () => readonly WorkspaceReadRoot[];
  /** Wall clock for returned timestamps. */
  readonly now?: () => number;
  /** Monotonic clock for deadlines. Defaults to `performance.now`. */
  readonly monotonic?: () => number;
  /** Caller-tunable per-call cap; clamped to `WORKSPACE_READ_MAX_BYTES`. */
  readonly max_read_bytes?: number;
  /** Caller-tunable list cap; clamped to the absolute maximum. */
  readonly max_list_entries?: number;
}

interface WorkspaceCallOptions {
  /** Per-call duration budget from start until the result is produced. */
  readonly deadline_ms?: number;
  readonly signal?: AbortSignal;
}

interface WorkspaceListInput extends WorkspaceCallOptions {
  /** Root-relative directory prefix. Empty string lists the root. */
  readonly path_prefix?: string;
  /** Optional root selector; when omitted the longest matching root wins. */
  readonly root_id?: string;
  readonly limit: number;
}

interface WorkspaceReadRange {
  /** Inclusive UTF-8 byte offset. */
  readonly start: number;
  /** Exclusive UTF-8 byte offset. */
  readonly end: number;
}

export interface WorkspaceReadInput extends WorkspaceCallOptions {
  readonly path: string;
  readonly root_id?: string;
  readonly range?: WorkspaceReadRange;
  readonly max_bytes?: number;
}

interface WorkspaceStatInput extends WorkspaceCallOptions {
  readonly path: string;
  readonly root_id?: string;
}

type WorkspaceEntryKind = "file" | "directory" | "other";

interface WorkspacePrunedEntry {
  readonly path_rel: string;
  readonly reason:
    | "sensitive"
    | "symlink"
    | "special"
    | "not_found"
    | "escaped_root"
    | "limit";
}

interface WorkspaceListEntry {
  readonly name: string;
  readonly path_rel: string;
  readonly kind: WorkspaceEntryKind;
  readonly byte_length: number;
  readonly modified_at: number;
}

interface WorkspaceListResult {
  readonly root_id: string;
  readonly path_rel: string;
  readonly entries: readonly WorkspaceListEntry[];
  readonly truncated: boolean;
  readonly pruned: readonly WorkspacePrunedEntry[];
}

type WorkspaceContentEncoding = "utf8" | "binary" | "invalid_utf8";

export interface WorkspaceReadResult {
  readonly root_id: string;
  readonly path_rel: string;
  /** Full file length, not the length of the returned range. */
  readonly byte_length: number;
  readonly range: WorkspaceReadRange;
  /** Bytes of the returned range; bounded by the 1 MiB cap. */
  readonly bytes: Uint8Array;
  /** Decoded text, or `null` when the range is binary or not valid UTF-8. */
  readonly text: string | null;
  readonly binary: boolean;
  readonly encoding: WorkspaceContentEncoding;
  /** `sha256` over the returned range bytes. */
  readonly content_hash: Hash;
  readonly modified_at: number;
}

interface WorkspaceStatResult {
  readonly root_id: string;
  readonly path_rel: string;
  readonly kind: WorkspaceEntryKind;
  readonly byte_length: number;
  readonly modified_at: number;
  /** `stat` never reads content, so the hash is always `null`. */
  readonly content_hash: Hash | null;
}

export interface WorkspaceReadPort {
  list(input: WorkspaceListInput): Promise<Result<WorkspaceListResult, ErrorEnvelope>>;
  read(input: WorkspaceReadInput): Promise<Result<WorkspaceReadResult, ErrorEnvelope>>;
  stat(input: WorkspaceStatInput): Promise<Result<WorkspaceStatResult, ErrorEnvelope>>;
}

/** A read plus the synchronous guard that revalidates it. */
export interface WorkspaceObservedValue {
  readonly value: WorkspaceReadResult;
  /**
   * Re-checks the observed path, identity, version, root identity and the
   * original deadline/signal. It never extends the call's budget.
   */
  checkSync(): Result<void, ErrorEnvelope>;
}

/**
 * Concrete kernel port. `readObserved` shares the synchronous read kernel with
 * `read`; observation additionally requires an approved live root pin and
 * returns a guard that can be re-run after the value crosses a boundary.
 */
export interface KernelWorkspaceReadPort extends WorkspaceReadPort {
  readObserved(input: WorkspaceReadInput): Promise<Result<WorkspaceObservedValue, ErrorEnvelope>>;
}

type WorkspaceFailureCode =
  | "E_WORKSPACE_READ_DENIED"
  | "E_WORKSPACE_READ_TOO_LARGE"
  | "E_WORKSPACE_READ_UNSUPPORTED"
  | "E_WORKSPACE_CHANGED"
  | "E_SOURCE_NOT_FOUND"
  | "E_DEADLINE_EXCEEDED"
  | "E_CANCELLED";

const WORKSPACE_ERROR_META: Readonly<
  Record<
    WorkspaceFailureCode,
    { readonly category: ErrorCategory; readonly retryable: boolean; readonly message_key: string }
  >
> = {
  E_WORKSPACE_READ_DENIED: {
    category: "authorization",
    retryable: false,
    message_key: "error.workspace.read_denied"
  },
  E_WORKSPACE_READ_TOO_LARGE: {
    category: "source",
    retryable: false,
    message_key: "error.workspace.read_too_large"
  },
  E_WORKSPACE_READ_UNSUPPORTED: {
    category: "policy",
    retryable: false,
    message_key: "error.workspace.read_unsupported"
  },
  E_WORKSPACE_CHANGED: {
    category: "conflict",
    retryable: true,
    message_key: "error.workspace.changed"
  },
  E_SOURCE_NOT_FOUND: {
    category: "not_found",
    retryable: false,
    message_key: "error.source.not_found"
  },
  E_DEADLINE_EXCEEDED: {
    category: "deadline",
    retryable: true,
    message_key: "error.deadline.exceeded"
  },
  E_CANCELLED: {
    category: "deadline",
    retryable: false,
    message_key: "error.request.cancelled"
  }
};

const DENIED_DETAILS: ErrorDetails = {
  kind: "authorization",
  object_type: "workspace_path",
  denied_dimension: "path"
};

const CHANGED_DETAILS: ErrorDetails = { kind: "none" };

function workspaceFailure(
  code: WorkspaceFailureCode,
  _rule: string,
  details: ErrorDetails = DENIED_DETAILS
): Result<never, ErrorEnvelope> {
  const meta = WORKSPACE_ERROR_META[code];
  return err(
    makeErrorEnvelope({
      code,
      category: meta.category,
      message_key: meta.message_key,
      stage: "workspace_read",
      details,
      retryable: meta.retryable,
      side_effect: "none"
    })
  );
}

function fieldFailure(code: WorkspaceFailureCode, rule: string): Result<never, ErrorEnvelope> {
  return workspaceFailure(code, rule, { kind: "field", path: "request", rule });
}

function tooLargeFailure(): Result<never, ErrorEnvelope> {
  return workspaceFailure(
    "E_WORKSPACE_READ_TOO_LARGE",
    "max_1mib",
    {
      kind: "source",
      source_ref: "blob://sha256:" + "0".repeat(64) + "#bytes=0-0",
      reason: "too_large"
    }
  );
}

/* ------------------------------------------------------------------ */
/* Sensitive-name policy                                               */
/* ------------------------------------------------------------------ */

const SENSITIVE_EXACT_NAMES: ReadonlySet<string> = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  ".gitconfig",
  "credentials",
  "credentials.json",
  "secrets.json",
  "auth.json",
  "tokens.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519"
]);

const SENSITIVE_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".docker",
  ".kube",
  ".terraform.d"
]);

const SENSITIVE_SUFFIXES: readonly string[] = [
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk"
];

function isSensitiveName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".git" || lower === ".git/objects") {
    return true;
  }
  if (SENSITIVE_DIRECTORY_NAMES.has(lower) || SENSITIVE_EXACT_NAMES.has(lower)) {
    return true;
  }
  if (lower.startsWith(".env.") || lower.startsWith("credentials.") || lower.startsWith("secrets.")) {
    return true;
  }
  return SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/** True for a path name the port never lists or reads. */
export function isWorkspacePathDenied(name: string): boolean {
  return isSensitiveName(name);
}

/* ------------------------------------------------------------------ */
/* Path resolution                                                    */
/* ------------------------------------------------------------------ */

interface ResolvedRoot {
  readonly root_id: string;
  readonly path: string;
  readonly stats: BigIntStats;
  readonly identity_pin: RootIdentityPin | null;
}

interface Candidate {
  readonly root: ResolvedRoot;
  readonly path_rel: string;
  readonly absolute: string;
}

interface TargetStat {
  readonly root: ResolvedRoot;
  readonly path_rel: string;
  readonly absolute: string;
  readonly stats: BigIntStats;
}

function rootPinMatches(
  pin: RootIdentityPin,
  rootId: string,
  stats: BigIntStats
): boolean {
  return (
    pin.schema_version === "rsi.root_identity/1" &&
    pin.root_id === rootId &&
    pin.identity_kind === (process.platform === "win32" ? "file_id" : "dev_inode") &&
    pin.device_id === stats.dev.toString() &&
    pin.file_id === stats.ino.toString()
  );
}

function rootIdentityUnchanged(root: ResolvedRoot): boolean {
  let stats: BigIntStats;
  try {
    stats = lstatSync(root.path, { bigint: true });
  } catch {
    return false;
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
  if (!sameIdentity(root.stats, stats) || !sameVersion(root.stats, stats)) return false;
  try {
    if (realpathSync(root.path) !== root.path) return false;
  } catch {
    return false;
  }
  if (root.identity_pin === null) return true;
  return rootPinMatches(root.identity_pin, root.root_id, stats);
}

function inspectRoot(root: WorkspaceReadRoot): ResolvedRoot | null {
  if (!isAbsolute(root.path) || root.path.includes("\u0000")) {
    return null;
  }
  const normalized = normalizePath(root.path);
  if (normalized !== root.path || resolvePath(root.path) !== root.path) {
    return null;
  }
  let stats: BigIntStats;
  try {
    stats = lstatSync(root.path, { bigint: true });
  } catch {
    return null;
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    return null;
  }
  let real: string;
  try {
    real = realpathSync(root.path);
  } catch {
    return null;
  }
  if (real !== root.path) {
    return null;
  }
  const identityPin = root.identity_pin ?? null;
  if (identityPin !== null && !rootPinMatches(identityPin, root.root_id, stats)) {
    return null;
  }
  return { root_id: root.root_id, path: root.path, stats, identity_pin: identityPin };
}

function usableRoots(deps: WorkspaceReadPortDeps): readonly ResolvedRoot[] {
  const roots: ResolvedRoot[] = [];
  for (const root of deps.roots()) {
    const inspected = inspectRoot(root);
    if (inspected !== null) {
      roots.push(inspected);
    }
  }
  return roots;
}

function normalizeRelative(input: string): string | null {
  if (input.includes("\u0000")) {
    return null;
  }
  if (input.startsWith("\\\\") || input.startsWith("//") || /^[A-Za-z]:/.test(input)) {
    return null;
  }
  const candidate = input.replace(/\\/g, "/");
  if (candidate.startsWith("/")) {
    return null;
  }
  if (candidate === "") {
    return "";
  }
  const normalized = posixPath.normalize(candidate);
  if (normalized === ".") {
    return "";
  }
  if (normalized === ".." || normalized.startsWith("../") || posixPath.isAbsolute(normalized)) {
    return null;
  }
  return normalized;
}

function candidateFor(root: ResolvedRoot, input: string): Candidate | null {
  if (isAbsolute(input)) {
    const normalized = normalizePath(input);
    if (normalized !== input) {
      return null;
    }
    const rel = relativePath(root.path, input).replace(/\\/g, "/");
    if (rel === "" || rel === ".") {
      return { root, path_rel: "", absolute: root.path };
    }
    if (rel.startsWith("..") || posixPath.isAbsolute(rel)) {
      return null;
    }
    return { root, path_rel: rel, absolute: input };
  }
  const rel = normalizeRelative(input);
  if (rel === null) {
    return null;
  }
  const absolute = rel === "" ? root.path : join(root.path, ...rel.split("/"));
  const relativeCheck = relativePath(root.path, absolute).replace(/\\/g, "/");
  if (relativeCheck.startsWith("..") || posixPath.isAbsolute(relativeCheck)) {
    return null;
  }
  return { root, path_rel: rel, absolute };
}

function resolveCandidates(
  deps: WorkspaceReadPortDeps,
  inputPath: string,
  rootId: string | undefined
): readonly Candidate[] {
  const roots = rootId === undefined ? usableRoots(deps) : usableRoots(deps).filter((r) => r.root_id === rootId);
  const candidates: Candidate[] = [];
  for (const root of roots) {
    const candidate = candidateFor(root, inputPath);
    if (candidate !== null) {
      candidates.push(candidate);
    }
  }
  // Longest root first so a nested approved root wins over its parent.
  candidates.sort((left, right) => right.root.path.length - left.root.path.length);
  return candidates;
}

function inspectTarget(candidate: Candidate): Result<TargetStat, ErrorEnvelope> {
  if (candidate.path_rel === "") {
    return ok({
      root: candidate.root,
      path_rel: "",
      absolute: candidate.root.path,
      stats: candidate.root.stats
    });
  }
  const segments = candidate.path_rel.split("/").filter((segment) => segment.length > 0);
  let current = candidate.root.path;
  let finalStats: BigIntStats = candidate.root.stats;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "segment");
    }
    if (isSensitiveName(segment)) {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "sensitive_path");
    }
    current = join(current, segment);
    let stats: BigIntStats;
    try {
      stats = lstatSync(current, { bigint: true });
    } catch {
      return fieldFailure("E_SOURCE_NOT_FOUND", "not_found");
    }
    if (stats.isSymbolicLink()) {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "symlink_component");
    }
    const last = index === segments.length - 1;
    if (!last && !stats.isDirectory()) {
      return fieldFailure("E_SOURCE_NOT_FOUND", "parent_not_directory");
    }
    if (last) {
      finalStats = stats;
    }
  }
  if (
    finalStats.isFIFO() ||
    finalStats.isSocket() ||
    finalStats.isCharacterDevice() ||
    finalStats.isBlockDevice()
  ) {
    return fieldFailure("E_WORKSPACE_READ_DENIED", "special_file");
  }
  let real: string;
  try {
    real = realpathSync(current);
  } catch {
    return fieldFailure("E_SOURCE_NOT_FOUND", "not_found");
  }
  if (real !== current) {
    return fieldFailure("E_WORKSPACE_READ_DENIED", "realpath_escape");
  }
  return ok({
    root: candidate.root,
    path_rel: candidate.path_rel,
    absolute: current,
    stats: finalStats
  });
}

function inspectTargetByPath(
  deps: WorkspaceReadPortDeps,
  input: { readonly path: string; readonly root_id?: string | undefined }
): Result<TargetStat, ErrorEnvelope> {
  const candidates = resolveCandidates(deps, input.path, input.root_id);
  if (candidates.length === 0) {
    return usableRoots(deps).length === 0
      ? fieldFailure("E_WORKSPACE_READ_UNSUPPORTED", "no_approved_roots")
      : fieldFailure("E_WORKSPACE_READ_DENIED", "outside_approved_roots");
  }
  let last: Result<TargetStat, ErrorEnvelope> | null = null;
  for (const candidate of candidates) {
    const inspected = inspectTarget(candidate);
    if (inspected.ok) {
      return inspected;
    }
    last = inspected;
    if (inspected.error.code === "E_SOURCE_NOT_FOUND") {
      continue;
    }
    return inspected;
  }
  return last ?? fieldFailure("E_SOURCE_NOT_FOUND", "not_found");
}

/* ------------------------------------------------------------------ */
/* Identity / version checks                                          */
/* ------------------------------------------------------------------ */

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameVersion(left: BigIntStats, right: BigIntStats): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function changed(): Result<never, ErrorEnvelope> {
  return workspaceFailure("E_WORKSPACE_CHANGED", "identity_changed", CHANGED_DETAILS);
}

/**
 * Opens the target read-only with `O_NOFOLLOW`. Shared by the read kernel and
 * the observation guard so both fail with the same symlink/open taxonomy.
 */
function openReadOnlyNoFollow(absolute: string): Result<number, ErrorEnvelope> {
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  try {
    return ok(openSync(absolute, fsConstants.O_RDONLY | noFollow));
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "ELOOP" || code === "EMLINK") {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "symlink_component");
    }
    if (code === "ENOENT") {
      return fieldFailure("E_SOURCE_NOT_FOUND", "not_found");
    }
    return fieldFailure("E_WORKSPACE_READ_DENIED", "open_failed");
  }
}

/**
 * Final path/root safety tail shared by the read kernel and the observation
 * guard: re-lstat the path, require the same identity and version, reject a
 * symlink or non-file, require the canonical path, and require the root's
 * identity/version pin to be unchanged.
 */
function verifyFinalTarget(
  target: TargetStat,
  expected: BigIntStats
): Result<void, ErrorEnvelope> {
  let onPath: BigIntStats;
  try {
    onPath = lstatSync(target.absolute, { bigint: true });
  } catch {
    return changed();
  }
  if (
    !sameIdentity(expected, onPath) ||
    !sameVersion(expected, onPath) ||
    !onPath.isFile() ||
    onPath.isSymbolicLink()
  ) {
    return changed();
  }
  try {
    if (realpathSync(target.absolute) !== target.absolute) {
      return changed();
    }
  } catch {
    return changed();
  }
  if (!rootIdentityUnchanged(target.root)) {
    return changed();
  }
  return ok(undefined);
}

/* ------------------------------------------------------------------ */
/* Binary detection                                                   */
/* ------------------------------------------------------------------ */

function scanContent(bytes: Uint8Array): { readonly binary: boolean; readonly encoding: WorkspaceContentEncoding } {
  for (let index = 0; index < bytes.byteLength; index += 1) {
    if (bytes[index] === 0) {
      return { binary: true, encoding: "binary" };
    }
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { binary: false, encoding: "utf8" };
  } catch {
    return { binary: true, encoding: "invalid_utf8" };
  }
}

/* ------------------------------------------------------------------ */
/* Call guards                                                        */
/* ------------------------------------------------------------------ */

interface ClockView {
  readonly started: number;
  readonly deadline: number;
  readonly signal: AbortSignal | undefined;
}

function checkCall(clock: ClockView, monotonic: () => number): ErrorEnvelope | null {
  if (clock.signal !== undefined && clock.signal.aborted) {
    const failure = workspaceFailure("E_CANCELLED", "cancelled");
    return failure.ok ? null : failure.error;
  }
  if (monotonic() - clock.started >= clock.deadline) {
    const failure = workspaceFailure("E_DEADLINE_EXCEEDED", "deadline");
    return failure.ok ? null : failure.error;
  }
  return null;
}

function readGuard(clock: ClockView, monotonic: () => number): Result<void, ErrorEnvelope> {
  const failure = checkCall(clock, monotonic);
  return failure === null ? ok(undefined) : err(failure);
}

/* ------------------------------------------------------------------ */
/* Port factory                                                       */
/* ------------------------------------------------------------------ */

function effectiveMaxBytes(deps: WorkspaceReadPortDeps, requested: number | undefined): number {
  const base = deps.max_read_bytes ?? WORKSPACE_READ_MAX_BYTES;
  const configured = Math.min(base, WORKSPACE_READ_MAX_BYTES);
  if (requested === undefined) {
    return configured;
  }
  if (!Number.isSafeInteger(requested) || requested < 1) {
    return 1;
  }
  return Math.min(requested, configured);
}

function effectiveListLimit(deps: WorkspaceReadPortDeps, requested: number): number {
  const base = deps.max_list_entries ?? WORKSPACE_LIST_MAX_ENTRIES;
  const configured = Math.min(base, WORKSPACE_LIST_ABSOLUTE_MAX_ENTRIES);
  if (!Number.isSafeInteger(requested) || requested < 1) {
    return 1;
  }
  return Math.min(requested, configured);
}

function makeClock(
  deps: WorkspaceReadPortDeps,
  options: WorkspaceCallOptions
): ClockView {
  const monotonic = deps.monotonic ?? ((): number => performance.now());
  const requested =
    options.deadline_ms !== undefined && Number.isSafeInteger(options.deadline_ms) && options.deadline_ms > 0
      ? options.deadline_ms
      : DEFAULT_CALL_DEADLINE_MS;
  // The hard ceiling is the contract; a caller may shorten it, never raise it.
  const deadline = Math.min(requested, DEFAULT_CALL_DEADLINE_MS);
  return { started: monotonic(), deadline, signal: options.signal };
}

/** Builds the read-only workspace port over the HOST-approved roots. */
export function createWorkspaceReadPort(deps: WorkspaceReadPortDeps): KernelWorkspaceReadPort {
  const monotonic = deps.monotonic ?? ((): number => performance.now());

  async function list(input: WorkspaceListInput): Promise<Result<WorkspaceListResult, ErrorEnvelope>> {
    const clock = makeClock(deps, input);
    const guarded = readGuard(clock, monotonic);
    if (!guarded.ok) {
      return guarded;
    }
    const prefix = input.path_prefix ?? "";
    const target = inspectTargetByPath(deps, { path: prefix, root_id: input.root_id });
    if (!target.ok) {
      return target;
    }
    if (!target.value.stats.isDirectory()) {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "not_a_directory");
    }

    const limit = effectiveListLimit(deps, input.limit);
    let names: string[];
    try {
      names = readdirSync(target.value.absolute);
    } catch {
      return fieldFailure("E_SOURCE_NOT_FOUND", "list_failed");
    }
    names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

    const entries: WorkspaceListEntry[] = [];
    const pruned: WorkspacePrunedEntry[] = [];
    let truncated = false;
    for (const name of names) {
      if (entries.length >= limit) {
        truncated = true;
        pruned.push({ path_rel: joinRel(target.value.path_rel, name), reason: "limit" });
        break;
      }
      const afterGuard = readGuard(clock, monotonic);
      if (!afterGuard.ok) {
        return afterGuard;
      }
      if (isSensitiveName(name)) {
        pruned.push({ path_rel: joinRel(target.value.path_rel, name), reason: "sensitive" });
        continue;
      }
      const absolute = join(target.value.absolute, name);
      let stats: BigIntStats;
      try {
        stats = lstatSync(absolute, { bigint: true });
      } catch {
        pruned.push({ path_rel: joinRel(target.value.path_rel, name), reason: "not_found" });
        continue;
      }
      if (stats.isSymbolicLink()) {
        pruned.push({ path_rel: joinRel(target.value.path_rel, name), reason: "symlink" });
        continue;
      }
      const kind: WorkspaceEntryKind = stats.isFile()
        ? "file"
        : stats.isDirectory()
          ? "directory"
          : "other";
      if (kind === "other") {
        pruned.push({ path_rel: joinRel(target.value.path_rel, name), reason: "special" });
        continue;
      }
      entries.push({
        name,
        path_rel: joinRel(target.value.path_rel, name),
        kind,
        byte_length: kind === "file" ? Number(stats.size) : 0,
        modified_at: Number(stats.mtimeMs)
      });
    }
    return ok({
      root_id: target.value.root.root_id,
      path_rel: target.value.path_rel,
      entries,
      truncated,
      pruned
    });
  }

  interface ReadCore {
    readonly value: WorkspaceReadResult;
    readonly target: TargetStat;
    readonly observed: BigIntStats;
    readonly clock: ClockView;
    readonly input: WorkspaceReadInput;
  }

  function readCore(
    clock: ClockView,
    input: WorkspaceReadInput,
    requirePin: boolean
  ): Result<ReadCore, ErrorEnvelope> {
    const guarded = readGuard(clock, monotonic);
    if (!guarded.ok) {
      return guarded;
    }
    const candidate = inspectTargetByPath(deps, { path: input.path, root_id: input.root_id });
    if (!candidate.ok) {
      return candidate;
    }
    if (requirePin && candidate.value.root.identity_pin === null) {
      // Observation consumes the live root pin. Legacy `read` keeps its
      // original path-only permission.
      return fieldFailure("E_WORKSPACE_READ_DENIED", "root_identity_pin_missing");
    }
    if (!candidate.value.stats.isFile()) {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "not_a_file");
    }

    const maxBytes = effectiveMaxBytes(deps, input.max_bytes);
    const pre = candidate.value.stats;
    const fullLength = Number(pre.size);

    let range: WorkspaceReadRange;
    if (input.range !== undefined) {
      const { start, end } = input.range;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > fullLength
      ) {
        return fieldFailure("E_WORKSPACE_READ_TOO_LARGE", "range_out_of_bounds");
      }
      if (end - start > maxBytes) {
        return tooLargeFailure();
      }
      range = { start, end };
    } else {
      if (fullLength > maxBytes) {
        return tooLargeFailure();
      }
      range = { start: 0, end: fullLength };
    }

    const openedFd = openReadOnlyNoFollow(candidate.value.absolute);
    if (!openedFd.ok) {
      return openedFd;
    }
    const fd = openedFd.value;

    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile()) {
        return fieldFailure("E_WORKSPACE_READ_DENIED", "not_a_file");
      }
      if (!sameIdentity(pre, opened) || !sameVersion(pre, opened)) {
        return changed();
      }
      const openedLength = Number(opened.size);
      if (openedLength !== fullLength) {
        return changed();
      }
      if (range.end > openedLength) {
        return fieldFailure("E_WORKSPACE_READ_TOO_LARGE", "range_out_of_bounds");
      }

      const length = range.end - range.start;
      const buffer = new Uint8Array(length);
      let offset = 0;
      while (offset < length) {
        const guardedRead = readGuard(clock, monotonic);
        if (!guardedRead.ok) {
          return guardedRead;
        }
        const bytesRead = readSync(fd, buffer, offset, length - offset, range.start + offset);
        if (bytesRead <= 0) {
          // Short read against a file whose stats did not move is an unstable
          // source; do not return partial bytes.
          return changed();
        }
        offset += bytesRead;
      }

      const after = fstatSync(fd, { bigint: true });
      if (
        !sameIdentity(opened, after) ||
        !sameVersion(opened, after) ||
        Number(after.size) !== openedLength
      ) {
        return changed();
      }
      const finalCheck = verifyFinalTarget(candidate.value, after);
      if (!finalCheck.ok) {
        return finalCheck;
      }

      const scan = scanContent(buffer);
      const text = scan.binary ? null : new TextDecoder("utf-8").decode(buffer);
      const value: WorkspaceReadResult = {
        root_id: candidate.value.root.root_id,
        path_rel: candidate.value.path_rel,
        byte_length: openedLength,
        range,
        bytes: buffer,
        text,
        binary: scan.binary,
        encoding: scan.encoding,
        content_hash: hashBytes(buffer),
        modified_at: Number(opened.mtimeMs)
      };

      // The guard runs after decode/hash as well: a deadline or cancellation
      // that lands during that work must not return a value.
      const afterWork = readGuard(clock, monotonic);
      if (!afterWork.ok) {
        return afterWork;
      }

      return ok({ value, target: candidate.value, observed: after, clock, input });
    } catch {
      return changed();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Closing a read-only descriptor has no business meaning here.
      }
    }
  }

  async function readFile(
    input: WorkspaceReadInput
  ): Promise<Result<WorkspaceReadResult, ErrorEnvelope>> {
    const clock = makeClock(deps, input);
    const core = readCore(clock, input, false);
    if (!core.ok) {
      return core;
    }
    return ok(core.value.value);
  }

  async function readObserved(
    input: WorkspaceReadInput
  ): Promise<Result<WorkspaceObservedValue, ErrorEnvelope>> {
    const clock = makeClock(deps, input);
    const core = readCore(clock, input, true);
    if (!core.ok) {
      return core;
    }
    const observation = core.value;
    return ok({
      value: observation.value,
      checkSync: (): Result<void, ErrorEnvelope> => checkObservation(observation)
    });
  }

  function checkObservation(observation: ReadCore): Result<void, ErrorEnvelope> {
    // The original clock, not a renewed one: the guard cannot extend the call.
    const guarded = readGuard(observation.clock, monotonic);
    if (!guarded.ok) {
      return guarded;
    }

    // Reuse the admission/containment/sensitive/per-segment symlink/realpath
    // inspector instead of a parallel check.
    const current = inspectTargetByPath(deps, {
      path: observation.input.path,
      root_id: observation.input.root_id
    });
    if (!current.ok) {
      return changed();
    }
    if (
      current.value.root.root_id !== observation.target.root.root_id ||
      current.value.path_rel !== observation.target.path_rel ||
      current.value.absolute !== observation.target.absolute ||
      !current.value.stats.isFile() ||
      !sameIdentity(observation.target.root.stats, current.value.root.stats) ||
      !sameVersion(observation.target.root.stats, current.value.root.stats) ||
      !sameIdentity(observation.observed, current.value.stats) ||
      !sameVersion(observation.observed, current.value.stats)
    ) {
      return changed();
    }

    const openedFd = openReadOnlyNoFollow(current.value.absolute);
    if (!openedFd.ok) {
      return changed();
    }
    const fd = openedFd.value;
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (
        !opened.isFile() ||
        !sameIdentity(observation.observed, opened) ||
        !sameVersion(observation.observed, opened)
      ) {
        return changed();
      }
      return verifyFinalTarget(observation.target, observation.observed);
    } catch {
      return changed();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Closing a read-only descriptor has no business meaning here.
      }
    }
  }

  async function statFile(input: WorkspaceStatInput): Promise<Result<WorkspaceStatResult, ErrorEnvelope>> {
    const clock = makeClock(deps, input);
    const guarded = readGuard(clock, monotonic);
    if (!guarded.ok) {
      return guarded;
    }
    const target = inspectTargetByPath(deps, { path: input.path, root_id: input.root_id });
    if (!target.ok) {
      return target;
    }
    const kind: WorkspaceEntryKind = target.value.stats.isFile()
      ? "file"
      : target.value.stats.isDirectory()
        ? "directory"
        : "other";
    if (kind === "other") {
      return fieldFailure("E_WORKSPACE_READ_DENIED", "special_file");
    }
    // A file stat is not trusted until an open confirms the same inode, so a
    // path swapped between `lstat` and the answer is reported, not returned.
    if (kind === "file") {
      const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
      let fd: number;
      try {
        fd = openSync(target.value.absolute, fsConstants.O_RDONLY | noFollow);
      } catch {
        return fieldFailure("E_WORKSPACE_READ_DENIED", "open_failed");
      }
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!sameIdentity(opened, target.value.stats) || !sameVersion(opened, target.value.stats)) {
          return changed();
        }
      } finally {
        closeSync(fd);
      }
    }
    return ok({
      root_id: target.value.root.root_id,
      path_rel: target.value.path_rel,
      kind,
      byte_length: kind === "file" ? Number(target.value.stats.size) : 0,
      modified_at: Number(target.value.stats.mtimeMs),
      content_hash: null
    });
  }

  return {
    list,
    read: readFile,
    stat: statFile,
    readObserved
  };
}

function joinRel(base: string, name: string): string {
  return base === "" ? name : `${base}/${name}`;
}

/**
 * Builds the port's `roots` callback from the FND root registry.
 *
 * Only root ids already present in `root_registration` are considered. The
 * absolute path comes from the registry's in-memory `approved_root`, never
 * from SQLite, a hash or a caller-supplied directory. A row whose live
 * approval is absent is skipped, so an empty result is the normal "no
 * workspace" state and supplementation falls back to HOST attachments.
 */
interface WorkspaceRootRegistryDeps {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly registry: Pick<RootRegistry, "lookup">;
}

export function createWorkspaceRootsFromRegistry(
  deps: WorkspaceRootRegistryDeps
): () => readonly WorkspaceReadRoot[] {
  return () => {
    let rows: Array<{ readonly root_id: string }>;
    try {
      rows = deps.connection
        .prepare<{ readonly root_id: string }>(
          "SELECT root_id FROM root_registration ORDER BY root_id ASC"
        )
        .all();
    } catch {
      return [];
    }
    const seen = new Set<string>();
    const roots: WorkspaceReadRoot[] = [];
    for (const row of rows) {
      const rootId = row.root_id;
      if (typeof rootId !== "string" || rootId.length === 0 || seen.has(rootId)) {
        continue;
      }
      seen.add(rootId);
      const found = deps.registry.lookup(rootId);
      if (!found.ok || found.value.approved_root === null) {
        continue;
      }
      roots.push({
        root_id: found.value.root_id,
        path: found.value.approved_root,
        identity_pin: {
          schema_version: "rsi.root_identity/1",
          root_id: found.value.root_id,
          identity_kind: found.value.identity_kind,
          device_id: found.value.device_id,
          file_id: found.value.file_id
        }
      });
    }
    return roots;
  };
}
