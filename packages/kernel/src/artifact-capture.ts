/**
 * Artifact capture before the QP evidence snapshot.
 *
 * The component hydrates the current requirement, its single `artifact_check`
 * criterion, source op and scope from committed projections, derives the root
 * from trusted constructor dependencies, reads the actual file through the
 * workspace port, and records one unbound observed `code` fact through the
 * injected FactService. It never writes requirement, verification, issue or
 * plan state, and it never turns a receipt or caller hash into a verifier
 * verdict.
 */

import {
  canonicalHash,
  canonicalJsonText,
  hashBytes,
  isHash,
  isId,
  isRecord,
  isSourceRef,
  isErrorCategory,
  isErrorCode,
  isErrorSideEffect,
  isErrorStage,
  makeErrorEnvelope,
  parseVersionBinding,
  toJsonValue,
  validateErrorDetailsForCode,
  type ErrorEnvelope,
  type Hash,
  type HostId,
  type HostMode,
  type Id,
  type Result,
  type SourceRef,
  type SourceRefPort,
  type VersionBinding
} from "@evoplug/core";
import { matchPathGlob } from "@evoplug/auth";
import {
  FactService,
  equalVersionBindings,
  isSafeRelativePath,
  validateRequirementScope,
  validateVersionBinding,
  type FactListQuery,
  type LedgerEventLogPort,
  type RequirementScope,
  type StateFactDraft,
  type StateFactView
} from "@evoplug/ledger";
import type { SqliteConnection } from "@evoplug/storage";

import type { WorkspaceReadPort } from "./workspace-read-port.js";

const MAX_CAPTURE_BYTES = 1_048_576;
const MAX_CAPTURE_ITEMS = 16;
const REQUIREMENT_PAGE_SIZE = 16;
const MAX_REQUIREMENT_PAGES = 8;
const CAPTURE_SCHEMA = "rsi.artifact_capture_receipt/1" as const;
const CAPTURE_KEY_SCHEMA = "rsi.artifact_capture_key/1" as const;

export interface ArtifactCaptureRootContext {
  readonly root_id: string;
  readonly root_path: string;
  readonly root_registration_hash: Hash;
  readonly host_id: HostId;
  readonly mode: HostMode;
  readonly config_space: string;
  readonly session_id: Id<"rts">;
  readonly session_state: "ready" | "closed";
  readonly working_directory: string;
  readonly project_id: string | null;
  readonly identity_kind: "dev_inode" | "file_id";
  readonly device_id: string;
  readonly file_id: string;
}

export interface ArtifactCaptureRootReadPort {
  resolve(input: {
    readonly event_id: Id<"ev">;
    readonly approved_roots: ReadonlyMap<string, string>;
    readonly signal?: AbortSignal;
    readonly deadline_ms?: number;
  }): Promise<Result<ArtifactCaptureRootContext, ErrorEnvelope>>;
}

export interface ArtifactStoredBytes {
  readonly source_ref: SourceRef;
  readonly content_hash: Hash;
  readonly byte_length: number;
}

/**
 * The frozen bytes writer. The shared composition supplies the existing
 * content-addressed blob write face; this module does not open a second store
 * or invent a receipt service.
 */
export interface ArtifactBlobWritePort {
  putText(text: string): Promise<Result<ArtifactStoredBytes, ErrorEnvelope>>;
  putBytes(bytes: Uint8Array): Promise<Result<ArtifactStoredBytes, ErrorEnvelope>>;
}

export interface ArtifactCurrentScopeReadPort {
  read(input: {
    readonly binding: VersionBinding;
    readonly signal?: AbortSignal;
  }): Promise<Result<VersionBinding, ErrorEnvelope>>;
}

export interface ArtifactFactReadPort {
  readFacts(query: FactListQuery): Promise<Result<readonly StateFactView[], ErrorEnvelope>>;
}

export interface ArtifactCaptureDeps {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly events: Pick<LedgerEventLogPort, "getEvent">;
  readonly facts: Pick<FactService, "recordFact">;
  readonly fact_read: ArtifactFactReadPort;
  readonly blobs: ArtifactBlobWritePort;
  readonly sources: Pick<SourceRefPort, "resolve">;
  readonly roots: ArtifactCaptureRootReadPort;
  readonly workspace: Pick<WorkspaceReadPort, "read">;
  readonly current_scope: ArtifactCurrentScopeReadPort;
  /**
   * Trusted constructor input; never accepted from a prepare request. A
   * function is read exactly once per `prepare` call so one top-level call
   * uses one immutable root snapshot. A plain map keeps the historical
   * injected-map form.
   */
  readonly approved_roots: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string>);
  readonly now: () => number;
}

export interface PrepareArtifactsCursor {
  readonly requirement_id: Id<"req">;
  readonly revision: number;
}

export interface PrepareArtifactsInput {
  readonly binding: VersionBinding;
  readonly signal?: AbortSignal;
  readonly cursor?: PrepareArtifactsCursor;
}

export interface PreparedArtifact {
  readonly status: "captured" | "reused";
  readonly fact_id: Id<"fact">;
  readonly fact_row_version: number;
  readonly requirement_id: Id<"req">;
  readonly requirement_revision: number;
  readonly source_event_id: Id<"ev">;
  readonly root_id: string;
  readonly path_rel: string;
  readonly artifact_version: Hash;
  readonly capture_key: Hash;
  readonly receipt_ref: SourceRef;
  readonly content_ref: SourceRef;
  readonly byte_length: number;
}

export interface PrepareArtifactsSummary {
  readonly status: "none" | "prepared" | "deferred";
  readonly artifacts: readonly PreparedArtifact[];
  readonly truncated: boolean;
  readonly next_cursor: PrepareArtifactsCursor | null;
}

export interface ArtifactCapture {
  prepare(input: PrepareArtifactsInput): Promise<Result<PrepareArtifactsSummary, ErrorEnvelope>>;
}

interface CurrentRequirementRow extends Record<string, unknown> {
  readonly requirement_id: string;
  readonly revision: number;
  readonly scope_json: string;
  readonly acceptance_json: string;
}

interface SourceOpRow extends Record<string, unknown> {
  readonly source_event_id: string;
  readonly source_ref: string;
}

interface CaptureReceipt {
  readonly schema_version: typeof CAPTURE_SCHEMA;
  readonly capture_key: Hash;
  readonly binding: VersionBinding;
  readonly scope: Omit<VersionBinding, "watermark">;
  readonly root_id: string;
  readonly root_registration_hash: Hash;
  readonly root_pin: {
    readonly host_id: string;
    readonly mode: string;
    readonly config_space: string;
    readonly session_id: string;
    readonly session_state: "ready" | "closed";
    readonly identity_kind: "dev_inode" | "file_id";
    readonly device_id: string;
    readonly file_id: string;
  };
  readonly path_rel: string;
  readonly artifact: {
    readonly artifact_version: Hash;
    readonly byte_length: number;
    readonly encoding: "utf8";
    readonly content_ref: SourceRef;
  };
  readonly criterion: {
    readonly path: string;
    readonly expected_hash: Hash;
  };
  readonly source: {
    readonly requirement_id: Id<"req">;
    readonly requirement_revision: number;
    readonly source_event_id: Id<"ev">;
    readonly source_ref: SourceRef;
    readonly scope_paths: readonly string[];
  };
  readonly observed_at: number;
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function approvedRootsSnapshot(
  source: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string>)
): ReadonlyMap<string, string> {
  return typeof source === "function" ? source() : source;
}

function captureError(
  code: "E_SCHEMA" | "E_SOURCE_NOT_FOUND" | "E_WORKSPACE_READ_DENIED" | "E_VERSION_BINDING" | "E_CONFLICT" | "E_CANCELLED",
  path: string,
  rule: string,
  category: ErrorEnvelope["category"] = "schema"
): ErrorEnvelope {
  return makeErrorEnvelope({
    code,
    category,
    message_key: `error.${code.toLowerCase()}`,
    stage: "artifact_capture",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path, rule }
  });
}

const ERROR_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "code",
  "category",
  "retryable",
  "side_effect",
  "message_key",
  "details",
  "stage",
  "detail_ref",
  "retry_after_ms",
  "trace_id"
]);

/** Closed check for an envelope thrown across an async port boundary. */
function isCompleteErrorEnvelope(value: unknown): value is ErrorEnvelope {
  try {
    return checkCompleteErrorEnvelope(value);
  } catch {
    // Hostile getters or Proxy traps in a rejected value are not a valid
    // envelope; the caller maps them to the safe internal failure.
    return false;
  }
}

function checkCompleteErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (!ERROR_ENVELOPE_KEYS.has(key)) return false;
  }
  if (value["schema_version"] !== "rsi.error/1") return false;
  const code = value["code"];
  if (typeof code !== "string" || !isErrorCode(code)) return false;
  const category = value["category"];
  if (typeof category !== "string" || !isErrorCategory(category)) return false;
  if (typeof value["retryable"] !== "boolean") return false;
  const sideEffect = value["side_effect"];
  if (typeof sideEffect !== "string" || !isErrorSideEffect(sideEffect)) return false;
  const messageKey = value["message_key"];
  if (typeof messageKey !== "string" || messageKey.length === 0 || messageKey.length > 128) return false;
  const stage = value["stage"];
  if (typeof stage !== "string" || !isErrorStage(stage)) return false;
  if (!validateErrorDetailsForCode(code, value["details"])) return false;
  const traceId = value["trace_id"];
  if (typeof traceId !== "string" || !isId(traceId, "ipc")) return false;
  if ("detail_ref" in value) {
    const detailRef = value["detail_ref"];
    if (typeof detailRef !== "string" || !isSourceRef(detailRef)) return false;
  }
  if ("retry_after_ms" in value) {
    const retryAfterMs = value["retry_after_ms"];
    if (typeof retryAfterMs !== "number" || !Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0) {
      return false;
    }
  }
  return true;
}

function unexpectedPrepareError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_INTERNAL",
    category: "internal",
    message_key: "error.internal.unexpected",
    stage: "artifact_capture",
    retryable: false,
    side_effect: "unknown",
    details: { kind: "internal", incident_id: "artifact_capture.prepare_unexpected" }
  });
}

interface ArtifactCriterion { readonly kind: "artifact_check"; readonly path: string; readonly expected_hash: Hash }

type AcceptanceClassification =
  | { readonly kind: "none" }
  | { readonly kind: "artifact"; readonly criterion: ArtifactCriterion }
  | { readonly kind: "invalid" };

function classifyAcceptance(text: string): AcceptanceClassification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (!Array.isArray(parsed)) return { kind: "invalid" };
  const artifactEntries = parsed.filter(
    (entry) => isRecord(entry) && entry["kind"] === "artifact_check"
  );
  if (artifactEntries.length === 0) return { kind: "none" };
  if (parsed.length !== 1) return { kind: "invalid" };
  const item = parsed[0];
  if (!isRecord(item) || item["kind"] !== "artifact_check") return { kind: "invalid" };
  const path = item["path"];
  const expected = item["expected_hash"];
  if (typeof path !== "string" || !isSafeRelativePath(path)) return { kind: "invalid" };
  if (typeof expected !== "string" || !isHash(expected)) return { kind: "invalid" };
  return { kind: "artifact", criterion: { kind: "artifact_check", path, expected_hash: expected } };
}

function parseScope(text: string): RequirementScope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const paths = parsed["paths"];
  const hosts = parsed["hosts"];
  const modes = parsed["modes"];
  const projectIds = parsed["project_ids"];
  if (
    !Array.isArray(paths) ||
    !paths.every((value) => typeof value === "string") ||
    !Array.isArray(hosts) ||
    !hosts.every((value) => typeof value === "string") ||
    !Array.isArray(modes) ||
    !modes.every((value) => typeof value === "string") ||
    !Array.isArray(projectIds) ||
    !projectIds.every((value) => typeof value === "string")
  ) {
    return null;
  }
  const scope = {
    paths: [...paths] as string[],
    hosts: [...hosts] as string[],
    modes: [...modes] as RequirementScope["modes"],
    project_ids: [...projectIds] as string[]
  };
  const valid = validateRequirementScope(scope);
  return valid.ok ? valid.value : null;
}

function scopeCovers(scope: RequirementScope, path: string): boolean {
  if (scope.paths.length === 0) return true;
  return scope.paths.some((entry) => {
    if (entry === path) return true;
    if (matchPathGlob(`/${entry}`, `/${path}`)) return true;
    return path.startsWith(entry.endsWith("/") ? entry : `${entry}/`);
  });
}

function scopeAllows(
  scope: RequirementScope,
  root: ArtifactCaptureRootContext,
  path: string
): boolean {
  if (!scopeCovers(scope, path)) return false;
  if (scope.hosts.length > 0 && !scope.hosts.includes(root.host_id)) return false;
  if (scope.modes.length > 0 && !scope.modes.includes("online")) return false;
  if (
    scope.project_ids.length > 0 &&
    (root.project_id === null || !scope.project_ids.includes(root.project_id))
  ) {
    return false;
  }
  return true;
}

function captureKey(
  binding: VersionBinding,
  root: ArtifactCaptureRootContext,
  pathRel: string,
  artifactVersion: Hash
): Hash {
  return canonicalHash({
    schema_version: CAPTURE_KEY_SCHEMA,
    task_id: binding.task_id,
    branch_id: binding.branch_id,
    input_epoch: binding.input_epoch,
    goal_version: binding.goal_version,
    config_version: binding.config_version,
    root_id: root.root_id,
    root_registration_hash: root.root_registration_hash,
    identity_kind: root.identity_kind,
    device_id: root.device_id,
    file_id: root.file_id,
    path_rel: pathRel,
    artifact_version: artifactVersion
  });
}

function receiptText(receipt: CaptureReceipt): string {
  return canonicalJsonText(toJsonValue(receipt));
}

type ReceiptRead =
  | { readonly kind: "valid"; readonly receipt: CaptureReceipt }
  | { readonly kind: "not_capture" }
  | { readonly kind: "malformed" }
  | { readonly kind: "unretrievable" };

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function onlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

const RECEIPT_ROOT_KEYS = new Set(["schema_version", "capture_key", "binding", "scope", "root_id", "root_registration_hash", "root_pin", "path_rel", "artifact", "criterion", "source", "observed_at"]);
const RECEIPT_BINDING_KEYS = new Set(["task_id", "branch_id", "input_epoch", "goal_version", "config_version", "watermark"]);
const RECEIPT_SCOPE_KEYS = new Set(["task_id", "branch_id", "input_epoch", "goal_version", "config_version"]);
const RECEIPT_ROOT_PIN_KEYS = new Set(["host_id", "mode", "config_space", "session_id", "session_state", "identity_kind", "device_id", "file_id"]);
const RECEIPT_ARTIFACT_KEYS = new Set(["artifact_version", "byte_length", "encoding", "content_ref"]);
const RECEIPT_CRITERION_KEYS = new Set(["path", "expected_hash"]);
const RECEIPT_SOURCE_KEYS = new Set(["requirement_id", "requirement_revision", "source_event_id", "source_ref", "scope_paths"]);

function receiptCaptureKey(receipt: CaptureReceipt): Hash {
  return canonicalHash({
    schema_version: CAPTURE_KEY_SCHEMA,
    task_id: receipt.binding.task_id,
    branch_id: receipt.binding.branch_id,
    input_epoch: receipt.binding.input_epoch,
    goal_version: receipt.binding.goal_version,
    config_version: receipt.binding.config_version,
    root_id: receipt.root_id,
    root_registration_hash: receipt.root_registration_hash,
    identity_kind: receipt.root_pin.identity_kind,
    device_id: receipt.root_pin.device_id,
    file_id: receipt.root_pin.file_id,
    path_rel: receipt.path_rel,
    artifact_version: receipt.artifact.artifact_version
  });
}

function receiptScopeEqual(receipt: CaptureReceipt): boolean {
  return (
    receipt.scope.task_id === receipt.binding.task_id &&
    receipt.scope.branch_id === receipt.binding.branch_id &&
    receipt.scope.input_epoch === receipt.binding.input_epoch &&
    receipt.scope.goal_version === receipt.binding.goal_version &&
    receipt.scope.config_version === receipt.binding.config_version
  );
}

function factMatchesReceipt(fact: StateFactView, receipt: CaptureReceipt): boolean {
  return (
    fact.artifact_version === receipt.artifact.artifact_version &&
    fact.source_ref === receipt.artifact.content_ref
  );
}

function parseCaptureReceipt(value: unknown): CaptureReceipt | null {
  const root = record(value);
  if (root === null || root["schema_version"] !== CAPTURE_SCHEMA) return null;
  if (!onlyKeys(root, RECEIPT_ROOT_KEYS)) return null;
  const captureKeyValue = root["capture_key"];
  if (typeof captureKeyValue !== "string" || !isHash(captureKeyValue)) return null;
  const bindingValue = record(root["binding"]);
  const scopeValue = record(root["scope"]);
  const rootPinValue = record(root["root_pin"]);
  const artifactValue = record(root["artifact"]);
  const criterionValue = record(root["criterion"]);
  const sourceValue = record(root["source"]);
  if (
    bindingValue === null || scopeValue === null || rootPinValue === null ||
    artifactValue === null || criterionValue === null || sourceValue === null ||
    !onlyKeys(bindingValue, RECEIPT_BINDING_KEYS) ||
    !onlyKeys(scopeValue, RECEIPT_SCOPE_KEYS) ||
    !onlyKeys(rootPinValue, RECEIPT_ROOT_PIN_KEYS) ||
    !onlyKeys(artifactValue, RECEIPT_ARTIFACT_KEYS) ||
    !onlyKeys(criterionValue, RECEIPT_CRITERION_KEYS) ||
    !onlyKeys(sourceValue, RECEIPT_SOURCE_KEYS)
  ) {
    return null;
  }
  const parsedBinding = parseVersionBinding(bindingValue);
  if (!parsedBinding.ok) return null;
  const binding = parsedBinding.value;
  const scope = {
    task_id: scopeValue["task_id"],
    branch_id: scopeValue["branch_id"],
    input_epoch: scopeValue["input_epoch"],
    goal_version: scopeValue["goal_version"],
    config_version: scopeValue["config_version"]
  };
  if (
    typeof scope.task_id !== "string" || !isId(scope.task_id, "task") ||
    typeof scope.branch_id !== "string" || !isId(scope.branch_id, "br") ||
    typeof scope.goal_version !== "string" || typeof scope.config_version !== "string" ||
    typeof scope.input_epoch !== "number" || !Number.isSafeInteger(scope.input_epoch)
  ) {
    return null;
  }
  const rootId = root["root_id"];
  const rootRegistrationHash = root["root_registration_hash"];
  const pathRel = root["path_rel"];
  const observedAt = root["observed_at"];
  if (
    typeof rootId !== "string" || typeof rootRegistrationHash !== "string" ||
    !isHash(rootRegistrationHash) || typeof pathRel !== "string" ||
    !isSafeRelativePath(pathRel) || typeof observedAt !== "number" ||
    !Number.isSafeInteger(observedAt) || observedAt < 0
  ) {
    return null;
  }
  const rootPin = {
    host_id: rootPinValue["host_id"],
    mode: rootPinValue["mode"],
    config_space: rootPinValue["config_space"],
    session_id: rootPinValue["session_id"],
    session_state: rootPinValue["session_state"],
    identity_kind: rootPinValue["identity_kind"],
    device_id: rootPinValue["device_id"],
    file_id: rootPinValue["file_id"]
  };
  if (
    typeof rootPin.host_id !== "string" || typeof rootPin.mode !== "string" ||
    typeof rootPin.config_space !== "string" || typeof rootPin.session_id !== "string" ||
    (rootPin.session_state !== "ready" && rootPin.session_state !== "closed") ||
    (rootPin.identity_kind !== "dev_inode" && rootPin.identity_kind !== "file_id") ||
    typeof rootPin.device_id !== "string" || typeof rootPin.file_id !== "string"
  ) {
    return null;
  }
  const artifactVersion = artifactValue["artifact_version"];
  const byteLength = artifactValue["byte_length"];
  const contentRef = artifactValue["content_ref"];
  if (
    typeof artifactVersion !== "string" || !isHash(artifactVersion) ||
    typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0 ||
    artifactValue["encoding"] !== "utf8" || typeof contentRef !== "string" || !isSourceRef(contentRef)
  ) {
    return null;
  }
  const criterionPath = criterionValue["path"];
  const expectedHash = criterionValue["expected_hash"];
  if (
    typeof criterionPath !== "string" || !isSafeRelativePath(criterionPath) ||
    typeof expectedHash !== "string" || !isHash(expectedHash)
  ) {
    return null;
  }
  const requirementId = sourceValue["requirement_id"];
  const requirementRevision = sourceValue["requirement_revision"];
  const sourceEventId = sourceValue["source_event_id"];
  const sourceRef = sourceValue["source_ref"];
  const scopePaths = sourceValue["scope_paths"];
  if (
    typeof requirementId !== "string" || !isId(requirementId, "req") ||
    typeof requirementRevision !== "number" || !Number.isSafeInteger(requirementRevision) || requirementRevision < 1 ||
    typeof sourceEventId !== "string" || !isId(sourceEventId, "ev") ||
    typeof sourceRef !== "string" || !isSourceRef(sourceRef) ||
    !Array.isArray(scopePaths) || !scopePaths.every((entry) => typeof entry === "string")
  ) {
    return null;
  }
  const receipt: CaptureReceipt = {
    schema_version: CAPTURE_SCHEMA,
    capture_key: captureKeyValue,
    binding,
    scope: {
      task_id: scope.task_id as Id<"task">,
      branch_id: scope.branch_id as Id<"br">,
      input_epoch: scope.input_epoch,
      goal_version: scope.goal_version,
      config_version: scope.config_version
    },
    root_id: rootId,
    root_registration_hash: rootRegistrationHash,
    root_pin: {
      host_id: rootPin.host_id,
      mode: rootPin.mode,
      config_space: rootPin.config_space,
      session_id: rootPin.session_id,
      session_state: rootPin.session_state,
      identity_kind: rootPin.identity_kind,
      device_id: rootPin.device_id,
      file_id: rootPin.file_id
    },
    path_rel: pathRel,
    artifact: {
      artifact_version: artifactVersion,
      byte_length: byteLength,
      encoding: "utf8",
      content_ref: contentRef
    },
    criterion: {
      path: criterionPath,
      expected_hash: expectedHash
    },
    source: {
      requirement_id: requirementId as Id<"req">,
      requirement_revision: requirementRevision,
      source_event_id: sourceEventId as Id<"ev">,
      source_ref: sourceRef,
      scope_paths: [...scopePaths] as string[]
    },
    observed_at: observedAt
  };
  return receiptScopeEqual(receipt) ? receipt : null;
}

async function readReceipt(
  sources: Pick<SourceRefPort, "resolve">,
  ref: SourceRef
): Promise<ReceiptRead> {
  const resolved = await sources.resolve(ref);
  if (!resolved.ok || !resolved.value.retrievable || resolved.value.bytes === null) {
    return { kind: "unretrievable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(resolved.value.bytes));
  } catch {
    return { kind: "malformed" };
  }
  const envelope = record(parsed);
  if (envelope === null || envelope["schema_version"] !== CAPTURE_SCHEMA) {
    return { kind: "not_capture" };
  }
  const receipt = parseCaptureReceipt(envelope);
  return receipt === null ? { kind: "malformed" } : { kind: "valid", receipt };
}

function sameScope(binding: VersionBinding, receipt: CaptureReceipt): boolean {
  return (
    binding.task_id === receipt.binding.task_id &&
    binding.branch_id === receipt.binding.branch_id &&
    binding.input_epoch === receipt.binding.input_epoch &&
    binding.goal_version === receipt.binding.goal_version &&
    binding.config_version === receipt.binding.config_version
  );
}

function sameRootIdentity(root: ArtifactCaptureRootContext, receipt: CaptureReceipt): boolean {
  return (
    root.root_id === receipt.root_id &&
    root.root_registration_hash === receipt.root_registration_hash &&
    root.identity_kind === receipt.root_pin.identity_kind &&
    root.device_id === receipt.root_pin.device_id &&
    root.file_id === receipt.root_pin.file_id
  );
}

export function createArtifactCapture(deps: ArtifactCaptureDeps): ArtifactCapture {
  async function currentCandidatePage(
    binding: VersionBinding,
    cursor: PrepareArtifactsCursor | null
  ): Promise<Result<readonly CurrentRequirementRow[], ErrorEnvelope>> {
    const rows = deps.connection
      .prepare<CurrentRequirementRow>(
        `SELECT h.requirement_id, h.revision, r.scope_json, r.acceptance_json
           FROM requirement_head h
           JOIN requirement r
             ON r.requirement_id = h.requirement_id AND r.revision = h.revision
          WHERE r.task_id = :task_id AND r.branch_id = :branch_id
            AND h.status = 'active' AND r.status = 'active'
            AND r.valid_from_event <= :watermark
            AND (r.valid_to_event IS NULL OR r.valid_to_event > :watermark)
            AND (:cursor_id IS NULL OR h.requirement_id > :cursor_id
                 OR (h.requirement_id = :cursor_id AND h.revision > :cursor_revision))
          ORDER BY h.requirement_id ASC, h.revision ASC
          LIMIT :limit`
      )
      .all({
        task_id: binding.task_id,
        branch_id: binding.branch_id,
        watermark: binding.watermark,
        cursor_id: cursor?.requirement_id ?? null,
        cursor_revision: cursor?.revision ?? 0,
        limit: REQUIREMENT_PAGE_SIZE
      });
    return { ok: true, status: "ok", value: rows };
  }

  async function sourceOp(requirementId: Id<"req">, revision: number): Promise<Result<SourceOpRow, ErrorEnvelope>> {
    const rows = deps.connection
      .prepare<SourceOpRow>(
        `SELECT source_event_id, source_ref
           FROM requirement_source
          WHERE requirement_id = :requirement_id AND requirement_revision = :revision
            AND role = 'original'
          ORDER BY source_event_id ASC
          LIMIT 2`
      )
      .all({ requirement_id: requirementId, revision });
    if (rows.length !== 1) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_CONFLICT", "requirement_source", "single_original_source_required", "conflict")
      };
    }
    const row = rows[0];
    if (row === undefined) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_SOURCE_NOT_FOUND", "requirement_source", "original_source_missing", "source")
      };
    }
    return { ok: true, status: "ok", value: row };
  }

  async function currentScopeStillValid(input: PrepareArtifactsInput): Promise<Result<void, ErrorEnvelope>> {
    if (signalAborted(input.signal)) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_CANCELLED", "signal", "aborted", "deadline")
      };
    }
    const current = await deps.current_scope.read({
      binding: input.binding,
      ...(input.signal === undefined ? {} : { signal: input.signal })
    });
    if (!current.ok) return current;
    if (!equalVersionBindings(input.binding, current.value)) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_VERSION_BINDING", "binding", "current_scope_required", "version")
      };
    }
    return { ok: true, status: "ok", value: undefined };
  }

  async function prepareOne(
    input: PrepareArtifactsInput,
    approvedRoots: ReadonlyMap<string, string>,
    candidate: {
      readonly requirement: CurrentRequirementRow;
      readonly criterion: ArtifactCriterion;
      readonly scope: RequirementScope;
    }
  ): Promise<Result<PreparedArtifact | null, ErrorEnvelope>> {
    if (signalAborted(input.signal)) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_CANCELLED", "signal", "aborted", "deadline")
      };
    }
    const { requirement, criterion, scope } = candidate;
    const requirementId = requirement.requirement_id as Id<"req">;
    const op = await sourceOp(requirementId, requirement.revision);
    if (!op.ok) return op;

    const event = await deps.events.getEvent(op.value.source_event_id as Id<"ev">);
    if (!event.ok) return event;
    if (event.value === null) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_SOURCE_NOT_FOUND", "source_event", "missing", "source")
      };
    }
    if (
      event.value.task_id !== input.binding.task_id ||
      event.value.branch_id !== input.binding.branch_id
    ) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_VERSION_BINDING", "source_event", "task_branch_mismatch", "version")
      };
    }

    const root = await deps.roots.resolve({
      event_id: op.value.source_event_id as Id<"ev">,
      approved_roots: approvedRoots,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      deadline_ms: 2_000
    });
    if (!root.ok) return root;
    if (
      root.value.host_id !== event.value.host_id ||
      root.value.config_space !== event.value.config_space
    ) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_VERSION_BINDING", "root", "host_config_mismatch", "version")
      };
    }
    if (!scopeAllows(scope, root.value, criterion.path)) {
      return { ok: true, status: "ok", value: null };
    }

    const read = await deps.workspace.read({
      root_id: root.value.root_id,
      path: criterion.path,
      deadline_ms: 2_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      max_bytes: MAX_CAPTURE_BYTES
    });
    if (!read.ok) return read;
    if (
      read.value.root_id !== root.value.root_id ||
      read.value.path_rel !== criterion.path ||
      read.value.text === null ||
      read.value.binary !== false ||
      read.value.encoding !== "utf8" ||
      read.value.range.start !== 0 ||
      read.value.range.end !== read.value.byte_length ||
      read.value.bytes.byteLength !== read.value.byte_length
    ) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_WORKSPACE_READ_DENIED", "artifact", "complete_utf8_full_file", "policy")
      };
    }
    const scopeAfterRead = await currentScopeStillValid(input);
    if (!scopeAfterRead.ok) return scopeAfterRead;
    const artifactVersion = hashBytes(read.value.bytes);
    // Capture records the actual observed artifact. Whether it satisfies the
    // requirement's expected hash belongs to the independent checker, not to
    // this observation. Only workspace self-consistency is checked here.
    if (read.value.content_hash !== artifactVersion) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_CONFLICT", "artifact", "workspace_hash_inconsistent", "conflict")
      };
    }

    const key = captureKey(input.binding, root.value, criterion.path, artifactVersion);
    const existing = await deps.fact_read.readFacts({
      binding: input.binding,
      kinds: ["code"]
    });
    if (!existing.ok) return existing;
    const sameSubject = existing.value.filter(
      (fact) =>
        fact.kind === "code" &&
        fact.subject === criterion.path &&
        fact.stale === false &&
        fact.binding.task_id === input.binding.task_id &&
        fact.binding.branch_id === input.binding.branch_id &&
        fact.binding.input_epoch === input.binding.input_epoch &&
        fact.binding.goal_version === input.binding.goal_version &&
        fact.binding.config_version === input.binding.config_version
    );
    for (const fact of sameSubject) {
      const receipt = await readReceipt(deps.sources, fact.producer_ref);
      if (receipt.kind === "unretrievable" || receipt.kind === "malformed") {
        return {
          ok: false,
          status: "rejected",
          error: captureError("E_CONFLICT", "producer_ref", "unreadable_capture_receipt", "conflict")
        };
      }
      if (receipt.kind === "not_capture") continue;
      if (receiptCaptureKey(receipt.receipt) !== receipt.receipt.capture_key) {
        return {
          ok: false,
          status: "rejected",
          error: captureError("E_CONFLICT", "capture_key", "receipt_key_recompute_mismatch", "conflict")
        };
      }
      if (receipt.receipt.capture_key === key) {
        if (
          !factMatchesReceipt(fact, receipt.receipt) ||
          fact.artifact_version !== artifactVersion ||
          receipt.receipt.artifact.artifact_version !== artifactVersion ||
          receipt.receipt.artifact.byte_length !== read.value.byte_length
        ) {
          return {
            ok: false,
            status: "rejected",
            error: captureError("E_CONFLICT", "fact", "capture_fact_receipt_mismatch", "conflict")
          };
        }
      }
      if (
        receipt.receipt.capture_key === key &&
        sameScope(input.binding, receipt.receipt) &&
        sameRootIdentity(root.value, receipt.receipt)
      ) {
        const scopeBeforeReuse = await currentScopeStillValid(input);
        if (!scopeBeforeReuse.ok) return scopeBeforeReuse;
        return {
          ok: true,
          status: "ok",
          value: {
            status: "reused",
            fact_id: fact.fact_id,
            fact_row_version: fact.row_version,
            requirement_id: requirementId,
            requirement_revision: requirement.revision,
            source_event_id: op.value.source_event_id as Id<"ev">,
            root_id: root.value.root_id,
            path_rel: criterion.path,
            artifact_version: artifactVersion,
            capture_key: key,
            receipt_ref: fact.producer_ref,
            content_ref: fact.source_ref,
            byte_length: read.value.byte_length
          }
        };
      }
      if (receipt.receipt.root_id === root.value.root_id) {
        if (!sameRootIdentity(root.value, receipt.receipt)) {
          return {
            ok: false,
            status: "rejected",
            error: captureError("E_CONFLICT", "root", "root_identity_changed_without_legal_cause", "conflict")
          };
        }
        if (receipt.receipt.artifact.artifact_version !== artifactVersion) {
          return {
            ok: false,
            status: "rejected",
            error: captureError("E_CONFLICT", "artifact", "version_changed_without_legal_cause", "conflict")
          };
        }
      }
    }

    if (signalAborted(input.signal)) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_CANCELLED", "signal", "aborted", "deadline")
      };
    }

    const storedFile = await deps.blobs.putBytes(read.value.bytes);
    if (!storedFile.ok) return storedFile;
    const receipt: CaptureReceipt = {
      schema_version: CAPTURE_SCHEMA,
      capture_key: key,
      binding: input.binding,
      scope: {
        task_id: input.binding.task_id,
        branch_id: input.binding.branch_id,
        input_epoch: input.binding.input_epoch,
        goal_version: input.binding.goal_version,
        config_version: input.binding.config_version
      },
      root_id: root.value.root_id,
      root_registration_hash: root.value.root_registration_hash,
      root_pin: {
        host_id: root.value.host_id,
        mode: root.value.mode,
        config_space: root.value.config_space,
        session_id: root.value.session_id,
        session_state: root.value.session_state,
        identity_kind: root.value.identity_kind,
        device_id: root.value.device_id,
        file_id: root.value.file_id
      },
      path_rel: criterion.path,
      artifact: {
        artifact_version: artifactVersion,
        byte_length: read.value.byte_length,
        encoding: "utf8",
        content_ref: storedFile.value.source_ref
      },
      criterion: {
        path: criterion.path,
        expected_hash: criterion.expected_hash
      },
      source: {
        requirement_id: requirementId,
        requirement_revision: requirement.revision,
        source_event_id: op.value.source_event_id as Id<"ev">,
        source_ref: op.value.source_ref as SourceRef,
        scope_paths: [...scope.paths]
      },
      observed_at: deps.now()
    };
    const storedReceipt = await deps.blobs.putText(receiptText(receipt));
    if (!storedReceipt.ok) return storedReceipt;

    const scopeBeforeRecord = await currentScopeStillValid(input);
    if (!scopeBeforeRecord.ok) return scopeBeforeRecord;

    const draft: StateFactDraft = {
      schema_version: "rsi.state_fact_draft/1",
      binding: input.binding,
      kind: "code",
      subject: criterion.path,
      value: canonicalJsonText({
        schema_version: "rsi.fact_value/code/1",
        path: criterion.path,
        artifact_version: artifactVersion
      }),
      truth_state: "observed",
      source_ref: storedFile.value.source_ref,
      producer_ref: storedReceipt.value.source_ref,
      artifact_version: artifactVersion,
      observed_at: deps.now()
    };
    const recorded = await deps.facts.recordFact(draft);
    if (!recorded.ok) return recorded;
    return {
      ok: true,
      status: "ok",
      value: {
        status: "captured",
        fact_id: recorded.value.fact_id,
        fact_row_version: recorded.value.row_version,
        requirement_id: requirementId,
        requirement_revision: requirement.revision,
        source_event_id: op.value.source_event_id as Id<"ev">,
        root_id: root.value.root_id,
        path_rel: criterion.path,
        artifact_version: artifactVersion,
        capture_key: key,
        receipt_ref: storedReceipt.value.source_ref,
        content_ref: storedFile.value.source_ref,
        byte_length: read.value.byte_length
      }
    };
  }

  async function cursorInCurrentScope(
    binding: VersionBinding,
    cursor: PrepareArtifactsCursor
  ): Promise<Result<void, ErrorEnvelope>> {
    if (!isId(cursor.requirement_id, "req") || !Number.isSafeInteger(cursor.revision) || cursor.revision < 1) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_SCHEMA", "cursor", "typed_requirement_cursor")
      };
    }
    const row = deps.connection
      .prepare<{ present: number }>(
        `SELECT 1 AS present
           FROM requirement_head h
           JOIN requirement r
             ON r.requirement_id = h.requirement_id AND r.revision = h.revision
          WHERE r.task_id = :task_id AND r.branch_id = :branch_id
            AND h.requirement_id = :requirement_id AND h.revision = :revision
            AND h.status = 'active' AND r.status = 'active'
          LIMIT 1`
      )
      .get({
        task_id: binding.task_id,
        branch_id: binding.branch_id,
        requirement_id: cursor.requirement_id,
        revision: cursor.revision
      });
    if (row === undefined) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_SCHEMA", "cursor", "cursor_outside_current_scope", "schema")
      };
    }
    return { ok: true, status: "ok", value: undefined };
  }

  async function prepareUnlocked(input: PrepareArtifactsInput): Promise<Result<PrepareArtifactsSummary, ErrorEnvelope>> {
    if (signalAborted(input.signal)) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_CANCELLED", "signal", "aborted", "deadline")
      };
    }
    const validated = validateVersionBinding(input.binding);
    if (!validated.ok) return validated;
    // One immutable root snapshot per top-level prepare, before the first
    // await. Every page and requirement in this call shares it.
    const approvedRoots = approvedRootsSnapshot(deps.approved_roots);
    const current = await deps.current_scope.read({
      binding: input.binding,
      ...(input.signal === undefined ? {} : { signal: input.signal })
    });
    if (!current.ok) return current;
    if (!equalVersionBindings(input.binding, current.value)) {
      return {
        ok: false,
        status: "rejected",
        error: captureError("E_VERSION_BINDING", "binding", "current_scope_required", "version")
      };
    }
    let cursor: PrepareArtifactsCursor | null = input.cursor ?? null;
    if (cursor !== null) {
      const guarded = await cursorInCurrentScope(input.binding, cursor);
      if (!guarded.ok) return guarded;
    }
    let nextCursor: PrepareArtifactsCursor | null = null;
    let exhausted = false;
    const artifacts: PreparedArtifact[] = [];
    for (let pageIndex = 0; pageIndex < MAX_REQUIREMENT_PAGES; pageIndex += 1) {
      const page = await currentCandidatePage(input.binding, cursor);
      if (!page.ok) return page;
      if (page.value.length === 0) {
        exhausted = true;
        break;
      }
      for (const requirement of page.value) {
        if (!isId(requirement.requirement_id, "req") ||
            !Number.isSafeInteger(requirement.revision) ||
            requirement.revision < 1) {
          return {
            ok: false,
            status: "rejected",
            error: captureError("E_SCHEMA", "requirement", "typed_requirement_cursor")
          };
        }
        cursor = {
          requirement_id: requirement.requirement_id,
          revision: requirement.revision
        };
        const acceptance = classifyAcceptance(requirement.acceptance_json);
        if (acceptance.kind === "none") continue;
        if (acceptance.kind === "invalid") {
          return {
            ok: false,
            status: "rejected",
            error: captureError("E_SCHEMA", "acceptance", "single_artifact_check_with_expected_hash")
          };
        }
        const scope = parseScope(requirement.scope_json);
        if (scope === null) {
          return {
            ok: false,
            status: "rejected",
            error: captureError("E_SCHEMA", "scope", "valid_requirement_scope")
          };
        }
        const prepared = await prepareOne(input, approvedRoots, {
          requirement,
          criterion: acceptance.criterion,
          scope
        });
        if (!prepared.ok) return prepared;
        if (prepared.value === null) continue;
        artifacts.push(prepared.value);
        if (artifacts.length === MAX_CAPTURE_ITEMS) {
          nextCursor = cursor;
          break;
        }
      }
      if (artifacts.length === MAX_CAPTURE_ITEMS) break;
      if (page.value.length < REQUIREMENT_PAGE_SIZE) {
        exhausted = true;
        break;
      }
    }
    if (artifacts.length >= MAX_CAPTURE_ITEMS) {
      nextCursor = cursor;
    } else if (!exhausted) {
      nextCursor = cursor;
    }
    return {
      ok: true,
      status: "ok",
      value: {
        status: artifacts.length > 0 ? "prepared" : nextCursor === null ? "none" : "deferred",
        artifacts,
        truncated: nextCursor !== null,
        next_cursor: nextCursor
      }
    };
  }

  let queue: Promise<void> = Promise.resolve();
  async function prepare(input: PrepareArtifactsInput): Promise<Result<PrepareArtifactsSummary, ErrorEnvelope>> {
    const prior = queue;
    let release: () => void = () => undefined;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await prepareUnlocked(input);
    } catch (error) {
      return {
        ok: false,
        status: "rejected",
        error: isCompleteErrorEnvelope(error) ? error : unexpectedPrepareError()
      };
    } finally {
      release();
    }
  }

  return { prepare };
}
