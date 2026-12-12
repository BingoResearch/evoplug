/**
 * Closed structured requirement source.
 *
 * The document is carried in the committed event's frozen content bytes. This
 * module parses it and writes one requirement op through the existing
 * RequirementService. It never accepts caller-supplied origin, directive,
 * proof, root or hash. The upload/normalization layer may inspect the same
 * bytes before ingest to derive an explicit directive; this writer only reads
 * the committed event.
 */

import {
  canonicalJsonText,
  hashBytes,
  hashUtf8,
  isHash,
  isId,
  isRecord,
  isSourceRef,
  makeErrorEnvelope,
  type ErrorEnvelope,
  type Hash,
  type Id,
  type Result,
  type SourceRef,
  type SourceRefPort
} from "@evoplug/core";
import {
  RequirementService,
  acceptanceListJson,
  isSafeRelativePath,
  requirementScopeJson,
  validateRequirementScope,
  validateVersionBinding,
  type AcceptanceCriterion,
  type LedgerPorts,
  type RequirementOpDraft,
  type RequirementScope
} from "@evoplug/ledger";
import type { SqliteConnection } from "@evoplug/storage";

export const REQUIREMENT_SOURCE_SCHEMA = "rsi.requirement_source/1" as const;

export interface RequirementSourceDocument {
  readonly schema_version: "rsi.requirement_source/1";
  readonly op: "add" | "clarify";
  readonly target_requirement_id: Id<"req"> | null;
  readonly expected_revision: number | null;
  readonly statement: string;
  readonly scope: RequirementScope;
  readonly acceptance: {
    readonly kind: "artifact_check";
    readonly path: string;
    readonly expected_hash: Hash;
  };
}

export type RequirementSourceInspection =
  | { readonly status: "none" }
  | { readonly status: "rejected"; readonly error: ErrorEnvelope }
  | {
      readonly status: "valid";
      readonly value: RequirementSourceDocument;
      /** The closed document is an explicit directive; origin still controls applied/proposed. */
      readonly directive_strength: "explicit";
    };

const ADD_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "op",
  "statement",
  "scope",
  "acceptance"
]);
const CLARIFY_KEYS: ReadonlySet<string> = new Set([
  ...ADD_KEYS,
  "target_requirement_id",
  "expected_revision"
]);
const SCOPE_KEYS: ReadonlySet<string> = new Set(["paths", "hosts", "modes", "project_ids"]);
const ACCEPTANCE_KEYS: ReadonlySet<string> = new Set(["kind", "path", "expected_hash"]);
const MODE_VALUES: ReadonlySet<string> = new Set(["online", "review", "trial", "global"]);
const DECLARED_SOURCE_MARKER = /"schema_version"\s*:\s*"rsi\.requirement_source\//u;

function sourceError(path: string, rule: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_SCHEMA",
    category: "schema",
    message_key: "error.schema",
    stage: "requirement_source",
    details: { kind: "field", path, rule }
  });
}

function rejected(path: string, rule: string): RequirementSourceInspection {
  return { status: "rejected", error: sourceError(path, rule) };
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return [...value];
}

type RequirementMode = RequirementScope["modes"][number];

function isRequirementMode(value: unknown): value is RequirementMode {
  return typeof value === "string" && MODE_VALUES.has(value);
}

function modeArray(value: unknown): RequirementScope["modes"] | null {
  if (!Array.isArray(value) || !value.every(isRequirementMode)) return null;
  return [...value];
}

function hasUnknownKey(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).some((key) => !allowed.has(key));
}

/**
 * Parses only the declared source envelope. Ordinary JSON is `none`, never an
 * error. A declared but malformed envelope is `rejected` so callers never fall
 * back to the legacy path.
 */
export function inspectRequirementSourceText(text: string): RequirementSourceInspection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Only a declared source marker turns malformed JSON into an error. The
    // full parser above remains the sole shape authority for valid JSON.
    return DECLARED_SOURCE_MARKER.test(text)
      ? rejected("$", "malformed_declared_json")
      : { status: "none" };
  }
  if (!isRecord(parsed)) return { status: "none" };
  const schemaVersion = parsed["schema_version"];
  if (typeof schemaVersion !== "string" || !schemaVersion.startsWith("rsi.requirement_source/")) {
    return { status: "none" };
  }
  if (schemaVersion !== REQUIREMENT_SOURCE_SCHEMA) {
    return rejected("schema_version", REQUIREMENT_SOURCE_SCHEMA);
  }
  const op = parsed["op"];
  if (op !== "add" && op !== "clarify") return rejected("op", "add_or_clarify");
  if (hasUnknownKey(parsed, op === "add" ? ADD_KEYS : CLARIFY_KEYS)) {
    return rejected("source", "unknown_field");
  }

  const statement = parsed["statement"];
  if (typeof statement !== "string" || statement.trim().length === 0) {
    return rejected("statement", "non_empty");
  }

  const scopeRaw = parsed["scope"];
  if (!isRecord(scopeRaw)) return rejected("scope", "object");
  if (hasUnknownKey(scopeRaw, SCOPE_KEYS)) return rejected("scope", "unknown_field");
  const paths = stringArray(scopeRaw["paths"]);
  const hosts = stringArray(scopeRaw["hosts"]);
  const modes = modeArray(scopeRaw["modes"]);
  const projectIds = stringArray(scopeRaw["project_ids"]);
  if (paths === null) return rejected("scope.paths", "string_array");
  if (hosts === null) return rejected("scope.hosts", "string_array");
  if (modes === null) return rejected("scope.modes", "closed_enum_array");
  if (projectIds === null) return rejected("scope.project_ids", "string_array");
  const scope: RequirementScope = { paths, hosts, modes, project_ids: projectIds };
  const scopeValid = validateRequirementScope(scope);
  if (!scopeValid.ok) return { status: "rejected", error: scopeValid.error };

  const acceptanceRaw = parsed["acceptance"];
  if (!isRecord(acceptanceRaw)) return rejected("acceptance", "object");
  if (hasUnknownKey(acceptanceRaw, ACCEPTANCE_KEYS)) {
    return rejected("acceptance", "unknown_field");
  }
  if (acceptanceRaw["kind"] !== "artifact_check") {
    return rejected("acceptance.kind", "artifact_check");
  }
  const path = acceptanceRaw["path"];
  if (typeof path !== "string" || !isSafeRelativePath(path)) {
    return rejected("acceptance.path", "safe_relative_path");
  }
  const expectedHash = acceptanceRaw["expected_hash"];
  if (typeof expectedHash !== "string" || !isHash(expectedHash)) {
    return rejected("acceptance.expected_hash", "sha256_lower_hex");
  }

  let targetRequirementId: Id<"req"> | null = null;
  let expectedRevision: number | null = null;
  if (op === "clarify") {
    const target = parsed["target_requirement_id"];
    const revision = parsed["expected_revision"];
    if (typeof target !== "string" || !isId(target, "req")) {
      return rejected("target_requirement_id", "req_id");
    }
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      return rejected("expected_revision", "positive_integer");
    }
    targetRequirementId = target;
    expectedRevision = revision;
  }

  return {
    status: "valid",
    directive_strength: "explicit",
    value: {
      schema_version: REQUIREMENT_SOURCE_SCHEMA,
      op,
      target_requirement_id: targetRequirementId,
      expected_revision: expectedRevision,
      statement,
      scope,
      acceptance: { kind: "artifact_check", path, expected_hash: expectedHash }
    }
  };
}

export interface RequirementSourceRecordedOutcome {
  readonly status: "source_recorded";
  readonly event_id: Id<"ev">;
  readonly op_id: Id<"reqop">;
  readonly requirement_id: Id<"req">;
  readonly op: "add" | "clarify";
  readonly op_status: "applied" | "proposed";
  readonly duplicate: boolean;
}

export type RequirementSourceProcessOutcome =
  | { readonly status: "not_applicable" }
  | RequirementSourceRecordedOutcome;

export interface RequirementSourceCommandDeps {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly ledger: LedgerPorts;
  readonly requirements: RequirementService;
  readonly sources: Pick<SourceRefPort, "resolve">;
}

export interface RequirementSourceCommand {
  process(eventId: Id<"ev">): Promise<Result<RequirementSourceProcessOutcome, ErrorEnvelope>>;
}

interface EventContentRow extends Record<string, unknown> {
  readonly payload_text: string;
  readonly content_ref: string | null;
  readonly content_hash: string | null;
  readonly content_bytes: number | null;
}

function payloadContent(row: EventContentRow): { readonly kind: string; readonly ref: SourceRef | null } | null {
  try {
    const parsed: unknown = JSON.parse(row.payload_text);
    if (!isRecord(parsed)) return null;
    const kind = parsed["kind"];
    if (typeof kind !== "string") return null;
    let ref: SourceRef | null = null;
    if (isRecord(parsed["content"])) {
      const contentRef = parsed["content"]["content_ref"];
      if (typeof contentRef === "string" && isSourceRef(contentRef)) ref = contentRef;
    }
    if (ref === null && row.content_ref !== null && isSourceRef(row.content_ref)) {
      ref = row.content_ref;
    }
    return { kind, ref };
  } catch {
    return null;
  }
}

function bindingError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_VERSION_BINDING",
    category: "version",
    message_key: "error.version_binding",
    stage: "requirement_source",
    details: { kind: "version", expected: "committed_source_binding", actual: "missing_input_epoch" }
  });
}

function versionError(expected: number, actual: number): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_STALE_VERSION",
    category: "conflict",
    message_key: "error.stale_version",
    stage: "requirement_source",
    details: { kind: "version", expected: String(expected), actual: String(actual) }
  });
}

function readError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_REQUIREMENT_SOURCE",
    category: "source",
    message_key: "error.requirement_source",
    stage: "requirement_source",
    details: { kind: "none" }
  });
}

function originError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_EVENT_ORIGIN_UNVERIFIED",
    category: "authorization",
    message_key: "error.event_origin_unverified",
    stage: "event_origin",
    details: { kind: "none" }
  });
}

function conflictError(eventId: Id<"ev">, existingHash: Hash, incomingHash: Hash): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_IDEMPOTENCY_CONFLICT",
    category: "conflict",
    message_key: "error.idempotency_conflict",
    stage: "requirement_source",
    details: {
      kind: "idempotency",
      key: eventId,
      existing_hash: existingHash,
      incoming_hash: incomingHash
    }
  });
}

export function createRequirementSourceCommand(
  deps: RequirementSourceCommandDeps
): RequirementSourceCommand {
  async function process(
    eventId: Id<"ev">
  ): Promise<Result<RequirementSourceProcessOutcome, ErrorEnvelope>> {
    const row = deps.connection
      .prepare<EventContentRow>(
        "SELECT payload_text, content_ref, content_hash, content_bytes FROM event_log WHERE event_id = :event_id"
      )
      .get({ event_id: eventId });
    if (row === undefined) return { ok: true, status: "ok", value: { status: "not_applicable" } };
    const payload = payloadContent(row);
    if (payload === null) return { ok: true, status: "ok", value: { status: "not_applicable" } };
    if (payload.kind !== "input.received" && payload.kind !== "feedback.observed") {
      return { ok: true, status: "ok", value: { status: "not_applicable" } };
    }
    if (payload.ref === null) {
      return { ok: false, status: "rejected", error: readError() };
    }
    const resolved = await deps.sources.resolve(payload.ref);
    if (!resolved.ok) {
      return { ok: false, status: resolved.status, error: resolved.error };
    }
    const bytes = resolved.value.bytes;
    const rowHash = row["content_hash"];
    const rowBytes = row["content_bytes"];
    if (
      !resolved.value.retrievable ||
      bytes === null ||
      typeof rowHash !== "string" ||
      !isHash(rowHash) ||
      typeof rowBytes !== "number" ||
      !Number.isSafeInteger(rowBytes) ||
      rowBytes < 0 ||
      bytes.byteLength !== rowBytes ||
      resolved.value.length !== rowBytes ||
      hashBytes(bytes) !== rowHash
    ) {
      return { ok: false, status: "rejected", error: readError() };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, status: "rejected", error: readError() };
    }
    const inspected = inspectRequirementSourceText(text);
    if (inspected.status === "none") {
      return { ok: true, status: "ok", value: { status: "not_applicable" } };
    }
    if (inspected.status === "rejected") {
      return { ok: false, status: "rejected", error: inspected.error };
    }
    const document = inspected.value;

    const event = await deps.ledger.events.getEvent(eventId);
    if (!event.ok) return event;
    if (event.value === null) return { ok: false, status: "rejected", error: readError() };
    const source = event.value;
    if (source.origin === "human") {
      if (source.human_attestation === null || source.native_session_id === null) {
        return { ok: false, status: "rejected", error: originError() };
      }
      const verdict = await deps.ledger.proof.verifyHuman({
        attestation: source.human_attestation,
        host_id: source.host_id,
        config_space: source.config_space,
        native_session_id: source.native_session_id,
        event_key: source.event_key
      });
      if (verdict !== "verified") return { ok: false, status: "rejected", error: originError() };
    } else if (source.origin !== "user") {
      return { ok: false, status: "rejected", error: originError() };
    }

    const query = {
      task_id: source.task_id,
      branch_id: source.branch_id,
      watermark: source.watermark
    };
    const [ops, heads] = await Promise.all([
      deps.ledger.projection.listRequirementOpRows(query),
      deps.ledger.projection.listRequirementHeads(query)
    ]);
    if (!ops.ok) return ops;
    if (!heads.ok) return heads;

    const acceptance: AcceptanceCriterion = {
      kind: "artifact_check",
      path: document.acceptance.path,
      expected_hash: document.acceptance.expected_hash
    };
    const incomingAcceptance = canonicalJsonText(acceptanceListJson([acceptance]));
    const incomingScope = canonicalJsonText(requirementScopeJson(document.scope));
    const incomingTextHash = hashUtf8(document.statement);
    const existing = ops.value.find((op) => op.source_event_id === eventId);
    if (existing !== undefined) {
      const existingRequirementId =
        existing.created_requirement_id ?? existing.target_requirement_id;
      const declarationMatches =
        existing.op === document.op &&
        existing.target_requirement_id === document.target_requirement_id &&
        existing.acceptance_json === incomingAcceptance &&
        existing.scope_json === incomingScope &&
        existing.source_text_hash === incomingTextHash &&
        existing.source_quote_ref === payload.ref &&
        existing.superseded_requirement_ids_json === "[]";
      if (
        !declarationMatches ||
        existingRequirementId === null ||
        (existing.status !== "applied" && existing.status !== "proposed")
      ) {
        return {
          ok: false,
          status: "conflict",
          error: conflictError(
            eventId,
            existing.content_hash,
            hashUtf8([incomingAcceptance, incomingScope, incomingTextHash].join("\u0000"))
          )
        };
      }
      return {
        ok: true,
        status: "ok",
        value: {
          status: "source_recorded",
          event_id: eventId,
          op_id: existing.op_id,
          requirement_id: existingRequirementId,
          op: document.op,
          op_status: existing.status,
          duplicate: true
        }
      };
    }

    if (document.op === "clarify" && document.target_requirement_id !== null) {
      const head = heads.value.find((item) => item.requirement_id === document.target_requirement_id);
      if (head === undefined) {
        return { ok: false, status: "rejected", error: versionError(document.expected_revision ?? 0, 0) };
      }
      if (head.revision !== document.expected_revision) {
        return {
          ok: false,
          status: "conflict",
          error: versionError(document.expected_revision ?? 0, head.revision)
        };
      }
    }

    const origin = source.origin === "human" ? "human" : "user";
    if (source.input_epoch === null) {
      return { ok: false, status: "rejected", error: bindingError() };
    }
    const bindingResult = validateVersionBinding({
      task_id: source.task_id,
      branch_id: source.branch_id,
      input_epoch: source.input_epoch,
      goal_version: source.goal_version,
      config_version: source.config_version,
      watermark: source.watermark
    });
    if (!bindingResult.ok) return bindingResult;
    const draft: RequirementOpDraft = {
      schema_version: "rsi.requirement_op/1",
      task_id: source.task_id,
      branch_id: source.branch_id,
      source_event_id: eventId,
      actor_origin: origin,
      directive_strength: source.directive_strength ?? "ambiguous",
      op: document.op,
      target_requirement_id: document.target_requirement_id,
      superseded_requirement_ids: [],
      statement_text: document.statement,
      scope: document.scope,
      acceptance: [acceptance],
      source_quote_ref: payload.ref,
      source_text_hash: hashUtf8(document.statement)
    };
    const recorded = await deps.requirements.recordRequirementOps({
      binding: bindingResult.value,
      source_event_id: eventId,
      results: [{ draft, extractor_status: null, conflict_requirement_ids: [] }],
      constraints: []
    });
    if (!recorded.ok) return recorded;
    const opId = recorded.value.op_ids[0];
    if (opId === undefined) {
      return {
        ok: false,
        status: "rejected",
        error: makeErrorEnvelope({
          code: "E_INTERNAL",
          category: "internal",
          message_key: "error.internal",
          stage: "requirement_source",
          details: { kind: "none" }
        })
      };
    }
    const after = await deps.ledger.projection.listRequirementOpRows(query);
    if (!after.ok) return after;
    const written = after.value.find((op) => op.op_id === opId);
    const requirementId = written?.created_requirement_id ?? written?.target_requirement_id ?? null;
    if (
      written === undefined ||
      requirementId === null ||
      (written.status !== "applied" && written.status !== "proposed")
    ) {
      return { ok: false, status: "rejected", error: readError() };
    }
    return {
      ok: true,
      status: "ok",
      value: {
        status: "source_recorded",
        event_id: eventId,
        op_id: opId,
        requirement_id: requirementId,
        op: document.op,
        op_status: written.status,
        duplicate: false
      }
    };
  }

  return { process };
}
