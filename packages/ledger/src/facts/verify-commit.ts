/**
 * Pure domain validator for one fact-verification commit image.
 *
 * The Kernel owns SQL, physical-column shape and safe JSON admission. This
 * module owns only ledger semantics over already-guarded Core JSON objects:
 * creation-binding visibility, payload/row identity, six-field binding, V2
 * content hash, independent flag, the builder-equivalent row and the
 * before/after state-fact transition. It imports no storage, QP or SQL.
 */

import {
  canonicalJsonText,
  isHash,
  isJsonObject,
  isSourceRef,
  isTruthState,
  newId,
  parseVersionBinding,
  STATE_ROW_COLUMNS,
  toJsonValue,
  type ErrorEnvelope,
  type Id,
  type JsonObject,
  type Result,
  type SourceRef,
  type VersionBinding
} from "@evoplug/core";
import type { FactVerificationRecordedPayloadV2 } from "../domain/facts.js";
import { factVerificationRowJson } from "../rows.js";
import { ledgerOk } from "../errors.js";
import { factVerificationContentHashV2 } from "../hashes.js";
import {
  buildFactVerificationRow,
  computeIndependent,
  validateReservationIds,
  validateSourceIds
} from "./verify.js";
import { isSortedUniqueStrings } from "../util.js";
import { equalVersionBindings, factVisibleUnder } from "../validation.js";

const STATE_FACT_SCHEMA = "rsi.state_fact_row/1" as const;
const FACT_VERIFICATION_SCHEMA = "rsi.fact_verification_row/1" as const;

const MUTABLE_STATE_FACT_COLUMNS: ReadonlySet<string> = new Set([
  "truth_state",
  "verifier_ref",
  "row_version"
]);

const JSON_ROW_COLUMNS: ReadonlySet<string> = new Set([
  "method_ref_json",
  "reservation_ids_json",
  "requirement_ids_json",
  "proposition_ids_json",
  "source_ids_json",
  "source_refs_json"
]);

export interface FactVerificationCommitImages {
  readonly payload: FactVerificationRecordedPayloadV2;
  readonly binding: VersionBinding;
  readonly fact_id: Id<"fact">;
  readonly verifier_ref: SourceRef;
  readonly event_id: Id<"ev">;
  /** Real committed row read back before this commit. */
  readonly state_fact_before: JsonObject;
  readonly state_fact_after: JsonObject;
  readonly verification_row: JsonObject;
  readonly expected_row_version?: number;
}

class DomainShapeError extends Error {
  readonly envelope: ErrorEnvelope;

  constructor(envelope: ErrorEnvelope) {
    super("fact verification commit image");
    this.name = "DomainShapeError";
    this.envelope = envelope;
  }
}

function schemaEnvelope(path: string, rule: string): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_STATE_ROW_SCHEMA",
    category: "schema",
    retryable: false,
    side_effect: "none",
    message_key: "error.storage.state_row_schema_invalid",
    details: { kind: "field", path, rule },
    stage: "ledger_validate",
    trace_id: newId("ipc")
  };
}

function identityEnvelope(path: string): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_VERSION_BINDING",
    category: "version",
    retryable: false,
    side_effect: "none",
    message_key: "error.version.binding",
    details: { kind: "field", path, rule: "input_identity_mismatch" },
    stage: "binding",
    trace_id: newId("ipc")
  };
}

function staleEnvelope(expected: number, actual: number): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_STALE_VERSION",
    category: "conflict",
    retryable: false,
    side_effect: "none",
    message_key: "error.version.stale",
    details: { kind: "version", expected: String(expected), actual: String(actual) },
    stage: "persist",
    trace_id: newId("ipc")
  };
}

function reject<T>(error: ErrorEnvelope, status: "rejected" | "conflict" = "rejected"): Result<T, ErrorEnvelope> {
  return { ok: false, status, error };
}

function schemaFailure<T>(path: string, rule: string): Result<T, ErrorEnvelope> {
  return reject(schemaEnvelope(path, rule));
}

function identityFailure<T>(path: string): Result<T, ErrorEnvelope> {
  return reject(identityEnvelope(path));
}

function staleFailure<T>(expected: number, actual: number): Result<T, ErrorEnvelope> {
  return reject(staleEnvelope(expected, actual), "conflict");
}

function stringField(row: JsonObject, key: string, path: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new DomainShapeError(schemaEnvelope(`${path}.${key}`, "string"));
  return value;
}

function numberField(row: JsonObject, key: string, path: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new DomainShapeError(schemaEnvelope(`${path}.${key}`, "integer"));
  }
  return value;
}

function nullableStringField(row: JsonObject, key: string, path: string): string | null {
  const value = row[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new DomainShapeError(schemaEnvelope(`${path}.${key}`, "string_null"));
  return value;
}

function parsedCreationBinding(row: JsonObject, path: string): VersionBinding {
  const parsed = parseVersionBinding({
    task_id: stringField(row, "task_id", path),
    branch_id: stringField(row, "branch_id", path),
    input_epoch: numberField(row, "input_epoch", path),
    goal_version: stringField(row, "goal_version", path),
    config_version: stringField(row, "config_version", path),
    watermark: numberField(row, "watermark", path)
  });
  if (!parsed.ok) throw new DomainShapeError(schemaEnvelope(`${path}.binding`, "version_binding"));
  return parsed.value;
}

function sameJsonText(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  try {
    return canonicalJsonText(toJsonValue(JSON.parse(left))) ===
      canonicalJsonText(toJsonValue(JSON.parse(right)));
  } catch {
    return false;
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  try {
    return canonicalJsonText(toJsonValue(left)) === canonicalJsonText(toJsonValue(right));
  } catch {
    return false;
  }
}

function compareRows(
  expected: JsonObject,
  actual: JsonObject,
  schema: string,
  path: string,
  jsonColumns: ReadonlySet<string>
): Result<void, ErrorEnvelope> {
  for (const column of STATE_ROW_COLUMNS[schema] ?? []) {
    const expectedValue = expected[column.name];
    const actualValue = actual[column.name];
    let equal: boolean;
    if (jsonColumns.has(column.name)) {
      equal =
        (typeof expectedValue === "string" || expectedValue === null) &&
        (typeof actualValue === "string" || actualValue === null)
          ? sameJsonText(expectedValue as string | null, actualValue as string | null)
          : sameValue(expectedValue, actualValue);
    } else {
      equal = sameValue(expectedValue, actualValue);
    }
    if (!equal) return schemaFailure(`${path}.${column.name}`, "builder_mismatch");
  }
  return ledgerOk(undefined);
}

function validate(input: FactVerificationCommitImages): Result<void, ErrorEnvelope> {
  const before = input.state_fact_before;
  const after = input.state_fact_after;
  const row = input.verification_row;
  const payload = input.payload;

  const beforeF = parsedCreationBinding(before, "state_fact_before");
  const afterF = parsedCreationBinding(after, "state_fact_after");
  if (!factVisibleUnder(beforeF, input.binding)) {
    return identityFailure("state_fact_before.creation_binding");
  }
  if (!equalVersionBindings(afterF, beforeF)) {
    return identityFailure("state_fact_after.creation_binding");
  }

  if (stringField(before, "fact_id", "state_fact_before") !== input.fact_id ||
      stringField(after, "fact_id", "state_fact_after") !== input.fact_id) {
    return identityFailure("state_fact.fact_id");
  }
  if (!equalVersionBindings(payload.verification_binding, input.binding)) {
    return identityFailure("payload.verification_binding");
  }
  if (payload.fact_id !== input.fact_id) return identityFailure("payload.fact_id");
  if (payload.verifier_ref !== input.verifier_ref) return identityFailure("payload.verifier_ref");

  const sourceIdsResult = validateSourceIds(payload.source_ids);
  if (!sourceIdsResult.ok) {
    return { ok: false, status: sourceIdsResult.status, error: sourceIdsResult.error };
  }
  const reservationIdsResult = validateReservationIds(payload.reservation_ids);
  if (!reservationIdsResult.ok) {
    return { ok: false, status: reservationIdsResult.status, error: reservationIdsResult.error };
  }
  if (!isSortedUniqueStrings(payload.source_refs)) {
    return schemaFailure("payload.source_refs", "sorted_unique");
  }
  if (!isSortedUniqueStrings(payload.requirement_ids)) {
    return schemaFailure("payload.requirement_ids", "sorted_unique");
  }
  if (!isSortedUniqueStrings(payload.proposition_ids)) {
    return schemaFailure("payload.proposition_ids", "sorted_unique");
  }

  if (stringField(row, "fact_id", "fact_verification_row") !== input.fact_id) {
    return schemaFailure("fact_verification_row.fact_id", "input_identity_mismatch");
  }
  if (stringField(row, "verifier_ref", "fact_verification_row") !== input.verifier_ref) {
    return schemaFailure("fact_verification_row.verifier_ref", "input_identity_mismatch");
  }
  if (stringField(row, "event_id", "fact_verification_row") !== input.event_id) {
    return schemaFailure("fact_verification_row.event_id", "input_identity_mismatch");
  }
  if (stringField(row, "content_hash", "fact_verification_row") !== payload.content_hash) {
    return schemaFailure("fact_verification_row.content_hash", "input_identity_mismatch");
  }
  const rowBinding: VersionBinding = {
    task_id: input.binding.task_id,
    branch_id: input.binding.branch_id,
    input_epoch: numberField(row, "input_epoch", "fact_verification_row"),
    goal_version: stringField(row, "goal_version", "fact_verification_row"),
    config_version: stringField(row, "config_version", "fact_verification_row"),
    watermark: numberField(row, "watermark", "fact_verification_row")
  };
  if (!equalVersionBindings(rowBinding, input.binding)) {
    return identityFailure("fact_verification_row.binding");
  }

  const beforeVersion = numberField(before, "row_version", "state_fact_before");
  const afterVersion = numberField(after, "row_version", "state_fact_after");
  const rowVersion = numberField(row, "row_version", "fact_verification_row");
  if (beforeVersion < 1) return schemaFailure("state_fact_before.row_version", "positive_integer");
  if (rowVersion < 1) return schemaFailure("fact_verification_row.row_version", "positive_integer");
  if (input.expected_row_version !== undefined &&
      input.expected_row_version !== beforeVersion) {
    return staleFailure(input.expected_row_version, beforeVersion);
  }
  if (afterVersion !== beforeVersion + 1) {
    return staleFailure(beforeVersion + 1, afterVersion);
  }

  if (!isHash(payload.content_hash)) return schemaFailure("payload.content_hash", "hash");
  const { content_hash: providedHash, ...payloadBody } = payload;
  if (factVerificationContentHashV2(payloadBody) !== providedHash) {
    return schemaFailure("payload.content_hash", "v2_content_hash_mismatch");
  }
  const producerRef = stringField(before, "producer_ref", "state_fact_before");
  if (!isSourceRef(producerRef)) return schemaFailure("state_fact_before.producer_ref", "source_ref");
  if (payload.independent !== computeIndependent(payload.verifier_ref, producerRef)) {
    return schemaFailure("payload.independent", "producer_independence_mismatch");
  }

  const rebuilt = buildFactVerificationRow({
    payload,
    event_id: input.event_id,
    method_ref_json: canonicalJsonText(toJsonValue(payload.method_ref)),
    reservation_ids_json: canonicalJsonText(toJsonValue([...payload.reservation_ids])),
    requirement_ids_json: canonicalJsonText(toJsonValue([...payload.requirement_ids])),
    proposition_ids_json: canonicalJsonText(toJsonValue([...payload.proposition_ids])),
    source_ids_json: canonicalJsonText(toJsonValue([...payload.source_ids])),
    source_refs_json: canonicalJsonText(toJsonValue([...payload.source_refs])),
    row_version: rowVersion
  });
  const rowCompare = compareRows(
    factVerificationRowJson(rebuilt),
    row,
    FACT_VERIFICATION_SCHEMA,
    "fact_verification_row",
    JSON_ROW_COLUMNS
  );
  if (!rowCompare.ok) return rowCompare;

  const afterTruth = stringField(after, "truth_state", "state_fact_after");
  if (!isTruthState(afterTruth)) {
    return schemaFailure("state_fact_after.truth_state", "truth_state");
  }
  const afterVerifier = nullableStringField(after, "verifier_ref", "state_fact_after");
  if (afterTruth === "verified" || afterTruth === "contradicted") {
    if (afterVerifier !== input.verifier_ref) {
      return schemaFailure("state_fact_after.verifier_ref", "input_verifier_required");
    }
  } else {
    const beforeVerifier = nullableStringField(before, "verifier_ref", "state_fact_before");
    if (afterVerifier !== beforeVerifier) {
      return schemaFailure("state_fact_after.verifier_ref", "before_verifier_required");
    }
  }
  for (const column of STATE_ROW_COLUMNS[STATE_FACT_SCHEMA] ?? []) {
    if (MUTABLE_STATE_FACT_COLUMNS.has(column.name)) continue;
    if (!sameValue(before[column.name], after[column.name])) {
      return schemaFailure(`state_fact_after.${column.name}`, "immutable_after_image");
    }
  }
  return ledgerOk(undefined);
}

/**
 * Validates one already-JSON/physical-guarded commit image. Returns a typed
 * envelope on every failure; it never evaluates SQL or mutates state.
 */
export function validateFactVerificationCommit(
  input: FactVerificationCommitImages
): Result<void, ErrorEnvelope> {
  if (!isJsonObject(input.state_fact_before) ||
      !isJsonObject(input.state_fact_after) ||
      !isJsonObject(input.verification_row)) {
    return schemaFailure("commit_images", "json_object");
  }
  try {
    return validate(input);
  } catch (error) {
    return error instanceof DomainShapeError
      ? reject(error.envelope)
      : schemaFailure("commit_images", "domain_validation");
  }
}
