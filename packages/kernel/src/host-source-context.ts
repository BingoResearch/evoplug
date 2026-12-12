/**
 * Kernel-private historical source context.
 *
 * The pure codec validates a closed snapshot document. It does not grant
 * authority; authority comes from the trusted committed frame selector below,
 * which must be given the expected event identity and the actual CAS bytes.
 *
 * A snapshot is either `bound` (a real registered root pin and a provided
 * relative cwd) or `unavailable` (a safe closed reason and no fabricated root).
 * Only `bound` is readable; every other branch fails closed.
 */

import {
  err,
  hashBytes,
  isHash,
  isHostId,
  isHostMode,
  isId,
  isRecord,
  makeErrorEnvelope,
  ok,
  type ErrorEnvelope,
  type Hash,
  type Id,
  type Result,
  type RootIdentityKind,
  type RootIdentityPin
} from "@evoplug/core";
import { isSafeRelativePath } from "@evoplug/ledger";

export const HOST_SOURCE_CONTEXT_SCHEMA = "rsi.host_source_context/1" as const;
export const HOST_SOURCE_CONTEXT_ROLE = "host_source_context" as const;

const UNSIGNED_DECIMAL_PATTERN = /^(0|[1-9][0-9]*)$/u;
const OPAQUE_ASCII_PATTERN = /^[\x21-\x7e]{1,256}$/u;

export type HostSourceCwdProvenance = "provided" | "inherited" | "unavailable";

export type HostSourceUnavailableReason =
  | "root_missing"
  | "cwd_missing"
  | "cwd_inherited"
  | "root_pin_mismatch"
  | "root_unavailable"
  | "scope_unavailable"
  | "registration_unavailable";

const UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  "root_missing",
  "cwd_missing",
  "cwd_inherited",
  "root_pin_mismatch",
  "root_unavailable",
  "scope_unavailable",
  "registration_unavailable"
]);

export interface HostSourceContextAuthSession {
  readonly session_id: Id<"rts">;
  readonly session_role: "host_session";
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
  readonly registration_hash: Hash;
  readonly adapter_id: Id<"adp">;
  readonly adapter_version: string;
  readonly implementation_hash: Hash;
  readonly artifact_hash: Hash;
  readonly config_hash: Hash;
  readonly started_at: number;
  readonly native_session_id: string;
}

interface HostSourceContextBase {
  readonly schema_version: typeof HOST_SOURCE_CONTEXT_SCHEMA;
  readonly role: typeof HOST_SOURCE_CONTEXT_ROLE;
  readonly state: "committed";
  readonly event_id: Id<"ev">;
  readonly event_key: Hash;
  readonly event_hash: Hash;
  readonly raw_hash: Hash;
  readonly content_hash: Hash | null;
  readonly auth_session: HostSourceContextAuthSession;
  readonly accepted_at: number;
}

export interface HostSourceContextBound extends HostSourceContextBase {
  readonly kind: "bound";
  /** The exact RootIdentityPin shape, never a second pin type. */
  readonly root: RootIdentityPin;
  readonly cwd_rel: string;
  readonly cwd_provenance: "provided";
}

export interface HostSourceContextUnavailable extends HostSourceContextBase {
  readonly kind: "unavailable";
  readonly reason: HostSourceUnavailableReason;
}

export type HostSourceContext = HostSourceContextBound | HostSourceContextUnavailable;

const BASE_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "role",
  "state",
  "kind",
  "event_id",
  "event_key",
  "event_hash",
  "raw_hash",
  "content_hash",
  "auth_session",
  "accepted_at"
]);
const BOUND_KEYS: ReadonlySet<string> = new Set([...BASE_KEYS, "root", "cwd_rel", "cwd_provenance"]);
const UNAVAILABLE_KEYS: ReadonlySet<string> = new Set([...BASE_KEYS, "reason"]);
const AUTH_KEYS: ReadonlySet<string> = new Set([
  "session_id",
  "session_role",
  "host_id",
  "mode",
  "config_space",
  "registration_hash",
  "adapter_id",
  "adapter_version",
  "implementation_hash",
  "artifact_hash",
  "config_hash",
  "started_at",
  "native_session_id"
]);
const PIN_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "root_id",
  "identity_kind",
  "device_id",
  "file_id"
]);

export function hostSourceContextError(path: string, rule: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_SCHEMA",
    category: "schema",
    message_key: "error.schema",
    stage: "host_source_context",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path, rule }
  });
}

function hasUnknownKey(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).some((key) => !allowed.has(key));
}

function nonEmptyString(value: unknown, max = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function safeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRootIdSyntax(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\u0000") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    value !== "." &&
    value !== ".." &&
    !/^[A-Za-z]:/.test(value) &&
    !value.startsWith("\\\\") &&
    !value.startsWith("//")
  );
}

function validPinString(kind: RootIdentityKind, value: unknown): value is string {
  if (typeof value !== "string") return false;
  return kind === "dev_inode" ? UNSIGNED_DECIMAL_PATTERN.test(value) : OPAQUE_ASCII_PATTERN.test(value);
}

function parseAuthSession(value: unknown): Result<HostSourceContextAuthSession, ErrorEnvelope> {
  if (!isRecord(value)) return err(hostSourceContextError("auth_session", "object"));
  if (hasUnknownKey(value, AUTH_KEYS)) {
    return err(hostSourceContextError("auth_session", "unknown_field"));
  }
  const sessionId = value["session_id"];
  const registrationHash = value["registration_hash"];
  const adapterId = value["adapter_id"];
  const implementationHash = value["implementation_hash"];
  const artifactHash = value["artifact_hash"];
  const configHash = value["config_hash"];
  const hostId = value["host_id"];
  const mode = value["mode"];
  if (typeof sessionId !== "string" || !isId(sessionId, "rts")) {
    return err(hostSourceContextError("auth_session.session_id", "rts_id"));
  }
  if (value["session_role"] !== "host_session") {
    return err(hostSourceContextError("auth_session.session_role", "host_session"));
  }
  if (typeof hostId !== "string" || !isHostId(hostId)) {
    return err(hostSourceContextError("auth_session.host_id", "host_id"));
  }
  if (typeof mode !== "string" || !isHostMode(mode)) {
    return err(hostSourceContextError("auth_session.mode", "host_mode"));
  }
  if (typeof adapterId !== "string" || !isId(adapterId, "adp")) {
    return err(hostSourceContextError("auth_session.adapter_id", "adp_id"));
  }
  if (typeof registrationHash !== "string" || !isHash(registrationHash)) {
    return err(hostSourceContextError("auth_session.registration_hash", "hash"));
  }
  if (typeof implementationHash !== "string" || !isHash(implementationHash)) {
    return err(hostSourceContextError("auth_session.implementation_hash", "hash"));
  }
  if (typeof artifactHash !== "string" || !isHash(artifactHash)) {
    return err(hostSourceContextError("auth_session.artifact_hash", "hash"));
  }
  if (typeof configHash !== "string" || !isHash(configHash)) {
    return err(hostSourceContextError("auth_session.config_hash", "hash"));
  }
  if (
    !nonEmptyString(value["config_space"], 256) ||
    !nonEmptyString(value["adapter_version"], 128) ||
    !nonEmptyString(value["native_session_id"], 512) ||
    !safeNonNegativeInt(value["started_at"])
  ) {
    return err(hostSourceContextError("auth_session", "fields"));
  }
  return ok({
    session_id: sessionId,
    session_role: "host_session",
    host_id: hostId,
    mode,
    config_space: value["config_space"],
    registration_hash: registrationHash,
    adapter_id: adapterId,
    adapter_version: value["adapter_version"],
    implementation_hash: implementationHash,
    artifact_hash: artifactHash,
    config_hash: configHash,
    started_at: value["started_at"],
    native_session_id: value["native_session_id"]
  });
}

function parseRootPin(value: unknown): Result<RootIdentityPin, ErrorEnvelope> {
  if (!isRecord(value)) return err(hostSourceContextError("root", "object"));
  if (hasUnknownKey(value, PIN_KEYS)) {
    return err(hostSourceContextError("root", "unknown_field"));
  }
  if (value["schema_version"] !== "rsi.root_identity/1") {
    return err(hostSourceContextError("root.schema_version", "const"));
  }
  const rootId = value["root_id"];
  const kind = value["identity_kind"];
  if (typeof rootId !== "string" || !isRootIdSyntax(rootId)) {
    return err(hostSourceContextError("root.root_id", "root_id"));
  }
  if (kind !== "dev_inode" && kind !== "file_id") {
    return err(hostSourceContextError("root.identity_kind", "closed"));
  }
  if (!validPinString(kind, value["device_id"]) || !validPinString(kind, value["file_id"])) {
    return err(hostSourceContextError("root", "pin_value"));
  }
  return ok({
    schema_version: "rsi.root_identity/1",
    root_id: rootId,
    identity_kind: kind,
    device_id: value["device_id"],
    file_id: value["file_id"]
  });
}

/**
 * Pure codec. It proves only that the document is a well-formed snapshot. It
 * never proves that the snapshot belongs to a committed event; that is the
 * selector's job.
 */
export function parseHostSourceContext(value: unknown): Result<HostSourceContext, ErrorEnvelope> {
  if (!isRecord(value)) return err(hostSourceContextError("$", "object"));
  const kind = value["kind"];
  const allowed = kind === "bound" ? BOUND_KEYS : kind === "unavailable" ? UNAVAILABLE_KEYS : BASE_KEYS;
  if (hasUnknownKey(value, allowed)) {
    return err(hostSourceContextError("$", "unknown_field"));
  }
  if (value["schema_version"] !== HOST_SOURCE_CONTEXT_SCHEMA) {
    return err(hostSourceContextError("schema_version", "const"));
  }
  if (value["role"] !== HOST_SOURCE_CONTEXT_ROLE) {
    return err(hostSourceContextError("role", "const"));
  }
  if (value["state"] !== "committed") {
    return err(hostSourceContextError("state", "committed"));
  }
  const eventId = value["event_id"];
  const eventKey = value["event_key"];
  const eventHash = value["event_hash"];
  const rawHash = value["raw_hash"];
  const contentHash = value["content_hash"];
  if (typeof eventId !== "string" || !isId(eventId, "ev")) {
    return err(hostSourceContextError("event_id", "event_id"));
  }
  if (typeof eventKey !== "string" || !isHash(eventKey)) {
    return err(hostSourceContextError("event_key", "hash"));
  }
  if (typeof eventHash !== "string" || !isHash(eventHash)) {
    return err(hostSourceContextError("event_hash", "hash"));
  }
  if (typeof rawHash !== "string" || !isHash(rawHash)) {
    return err(hostSourceContextError("raw_hash", "hash"));
  }
  if (contentHash !== null && (typeof contentHash !== "string" || !isHash(contentHash))) {
    return err(hostSourceContextError("content_hash", "hash_or_null"));
  }
  if (!safeNonNegativeInt(value["accepted_at"])) {
    return err(hostSourceContextError("accepted_at", "epoch_ms"));
  }
  const auth = parseAuthSession(value["auth_session"]);
  if (!auth.ok) return auth;
  if (value["accepted_at"] < auth.value.started_at) {
    return err(hostSourceContextError("accepted_at", "not_before_auth_started"));
  }
  const base = {
    schema_version: HOST_SOURCE_CONTEXT_SCHEMA,
    role: HOST_SOURCE_CONTEXT_ROLE,
    state: "committed" as const,
    event_id: eventId,
    event_key: eventKey,
    event_hash: eventHash,
    raw_hash: rawHash,
    content_hash: contentHash,
    auth_session: auth.value,
    accepted_at: value["accepted_at"]
  };
  if (kind === "unavailable") {
    const reason = value["reason"];
    if (typeof reason !== "string" || !UNAVAILABLE_REASONS.has(reason)) {
      return err(hostSourceContextError("reason", "closed"));
    }
    return ok({ ...base, kind: "unavailable", reason: reason as HostSourceUnavailableReason });
  }
  if (kind !== "bound") {
    return err(hostSourceContextError("kind", "closed"));
  }
  const cwdRel = value["cwd_rel"];
  if (typeof cwdRel !== "string") {
    return err(hostSourceContextError("cwd_rel", "string"));
  }
  // `relative(root, root)` is the empty relative path. It is legal only as the
  // root itself; never represent it with "." or a fake child.
  const cwdOk =
    cwdRel === ""
      ? true
      : isSafeRelativePath(cwdRel) &&
        !cwdRel.includes("\\") &&
        !/^[A-Za-z]:/.test(cwdRel);
  if (!cwdOk) {
    return err(hostSourceContextError("cwd_rel", "safe_relative_path"));
  }
  if (value["cwd_provenance"] !== "provided") {
    // Only a cwd this attempt actually provided is readable. Inherited or
    // unavailable provenance must be represented by the unavailable branch.
    return err(hostSourceContextError("cwd_provenance", "provided"));
  }
  const root = parseRootPin(value["root"]);
  if (!root.ok) return root;
  return ok({ ...base, kind: "bound", root: root.value, cwd_rel: cwdRel, cwd_provenance: "provided" });
}

export interface PreparedHostSourceContextExpected {
  /** In-memory only; never serialized into the snapshot blob or logged. */
  readonly session_nonce: string;
  readonly pid: number;
  readonly started_at: number;
  readonly working_directory: string | null;
  readonly registration_hash: Hash;
  readonly artifact_hash: Hash;
  readonly config_hash: Hash;
}

export interface PreparedHostSourceContextInput {
  readonly auth_session: HostSourceContextAuthSession;
  readonly raw_hash: Hash;
  readonly content_hash: Hash | null;
  readonly root: RootIdentityPin | null;
  readonly cwd_rel: string | null;
  readonly cwd_provenance: HostSourceCwdProvenance;
  readonly reason: HostSourceUnavailableReason | null;
  readonly accepted_at: number;
  /** In-memory pre-append CurrentAuth check; not part of the closed snapshot. */
  readonly expected: PreparedHostSourceContextExpected;
}

/**
 * Finalize the commit-time snapshot with the real allocated event identity.
 * It produces exactly one of the two closed branches; an absent root or a cwd
 * that this attempt did not provide becomes `unavailable`, never a fabricated
 * root.
 */
export function finalizeHostSourceContext(
  input: PreparedHostSourceContextInput,
  event: { readonly event_id: Id<"ev">; readonly event_key: Hash; readonly event_hash: Hash }
): HostSourceContext {
  const base = {
    schema_version: HOST_SOURCE_CONTEXT_SCHEMA,
    role: HOST_SOURCE_CONTEXT_ROLE,
    state: "committed" as const,
    event_id: event.event_id,
    event_key: event.event_key,
    event_hash: event.event_hash,
    raw_hash: input.raw_hash,
    content_hash: input.content_hash,
    auth_session: input.auth_session,
    accepted_at: input.accepted_at
  };
  if (input.root !== null && input.cwd_rel !== null && input.cwd_provenance === "provided") {
    return {
      ...base,
      kind: "bound",
      root: input.root,
      cwd_rel: input.cwd_rel,
      cwd_provenance: "provided"
    };
  }
  return {
    ...base,
    kind: "unavailable",
    reason: input.reason ?? "cwd_missing"
  };
}

export interface HostSourceContextExpectation {
  readonly event_id: Id<"ev">;
  readonly event_key: Hash;
  readonly event_hash: Hash;
  readonly raw_hash: Hash;
  readonly content_hash: Hash | null;
  /**
   * Identity/scope fields provable from the immutable upload/event/CoreSession/
   * adapter-registration domains. It deliberately excludes mutable fields such
   * as started_at, config_hash and artifact_hash: those are validated per
   * their own domain and must never be read from the current runtime row.
   */
  readonly identity: HostSourceContextIdentity;
}

export interface HostSourceContextIdentity {
  readonly session_id: Id<"rts">;
  readonly registration_hash: Hash;
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
  readonly adapter_id: Id<"adp">;
  readonly adapter_version: string;
  readonly implementation_hash: Hash;
  readonly native_session_id: string;
}

export type HostSourceContextFailureReason =
  | HostSourceUnavailableReason
  | "missing"
  | "unretrievable"
  | "hash_mismatch"
  | "malformed_extra"
  | "frame_mismatch"
  | "identity_mismatch"
  | "multiple_snapshots"
  | "lookup_error";

export interface HostSourceContextSelectionFailure {
  readonly ok: false;
  readonly status: "rejected";
  readonly reason: HostSourceContextFailureReason;
  readonly error: ErrorEnvelope;
}

export type HostSourceContextSelection =
  | { readonly ok: true; readonly status: string; readonly value: HostSourceContextBound }
  | HostSourceContextSelectionFailure;

function selectionFailure(
  code: "E_ROOT_UNAVAILABLE" | "E_CONFLICT" | "E_IO",
  incident: string,
  reason: HostSourceContextFailureReason
): HostSourceContextSelectionFailure {
  return {
    ok: false,
    status: "rejected",
    reason,
    error: makeErrorEnvelope({
      code,
      category: code === "E_CONFLICT" ? "conflict" : code === "E_IO" ? "storage" : "source",
      message_key: `error.${code.toLowerCase()}`,
      stage: "host_source_context",
      retryable: false,
      side_effect: "none",
      details: { kind: "internal", incident_id: incident }
    })
  };
}

function sameIdentity(
  auth: HostSourceContextAuthSession,
  identity: HostSourceContextIdentity
): boolean {
  return (
    auth.session_id === identity.session_id &&
    auth.registration_hash === identity.registration_hash &&
    auth.host_id === identity.host_id &&
    auth.mode === identity.mode &&
    auth.config_space === identity.config_space &&
    auth.adapter_id === identity.adapter_id &&
    auth.adapter_version === identity.adapter_version &&
    auth.implementation_hash === identity.implementation_hash &&
    auth.native_session_id === identity.native_session_id
  );
}

function matchesExpectation(context: HostSourceContext, expected: HostSourceContextExpectation): boolean {
  return (
    context.event_id === expected.event_id &&
    context.event_key === expected.event_key &&
    context.event_hash === expected.event_hash &&
    context.raw_hash === expected.raw_hash &&
    context.content_hash === expected.content_hash &&
    sameIdentity(context.auth_session, expected.identity)
  );
}

/**
 * Trusted-frame selector. The caller must pass the expected event identity from
 * the committed frame and a reader over actual CAS bytes. Public content and raw
 * blobs are excluded by hash. A candidate that cannot be read, a malformed or
 * unknown extra candidate, and a snapshot that does not match the expected
 * frame all fail closed; only one matching `bound` snapshot is accepted.
 */
export function selectHostSourceContext(input: {
  readonly expected: HostSourceContextExpectation;
  readonly blob_hashes: readonly Hash[];
  readonly read_blob: (hash: Hash) => Result<Uint8Array, ErrorEnvelope> | null;
}): HostSourceContextSelection {
  const excluded = new Set<Hash>();
  excluded.add(input.expected.raw_hash);
  if (input.expected.content_hash !== null) excluded.add(input.expected.content_hash);
  const candidates = input.blob_hashes.filter((hash) => !excluded.has(hash));
  if (candidates.length === 0) {
    return selectionFailure("E_ROOT_UNAVAILABLE", "host_source_context.missing", "missing");
  }
  let selected: HostSourceContextBound | null = null;
  for (const hash of candidates) {
    const bytes = input.read_blob(hash);
    if (bytes === null) {
      return selectionFailure("E_IO", "host_source_context.unretrievable", "unretrievable");
    }
    if (!bytes.ok) {
      return selectionFailure("E_IO", "host_source_context.unretrievable", "unretrievable");
    }
    // The candidate hash must be the actual content address of the bytes.
    if (hashBytes(bytes.value) !== hash) {
      return selectionFailure("E_CONFLICT", "host_source_context.hash_mismatch", "hash_mismatch");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value));
    } catch {
      return selectionFailure("E_CONFLICT", "host_source_context.malformed_extra", "malformed_extra");
    }
    const inspected = parseHostSourceContext(parsed);
    if (!inspected.ok) {
      return selectionFailure("E_CONFLICT", "host_source_context.malformed_extra", "malformed_extra");
    }
    if (!matchesExpectation(inspected.value, input.expected)) {
      const linkageMatches =
        inspected.value.event_id === input.expected.event_id &&
        inspected.value.event_key === input.expected.event_key &&
        inspected.value.event_hash === input.expected.event_hash &&
        inspected.value.raw_hash === input.expected.raw_hash &&
        inspected.value.content_hash === input.expected.content_hash;
      if (linkageMatches) {
        return selectionFailure(
          "E_ROOT_UNAVAILABLE",
          "host_source_context.identity_mismatch",
          "identity_mismatch"
        );
      }
      return selectionFailure("E_CONFLICT", "host_source_context.frame_mismatch", "frame_mismatch");
    }
    if (inspected.value.kind === "unavailable") {
      return selectionFailure(
        "E_ROOT_UNAVAILABLE",
        `host_source_context.${inspected.value.reason}`,
        inspected.value.reason
      );
    }
    if (selected !== null) {
      return selectionFailure("E_CONFLICT", "host_source_context.multiple_snapshots", "multiple_snapshots");
    }
    selected = inspected.value;
  }
  if (selected === null) {
    return selectionFailure("E_ROOT_UNAVAILABLE", "host_source_context.missing", "missing");
  }
  return ok(selected);
}
