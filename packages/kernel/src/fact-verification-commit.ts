/**
 * Kernel adapter for the Foundation fact-verification writer.
 *
 * Admission and snapshots are pure and run before the storage gate. All SQL,
 * scope/lineage checks, Core schema validation, Ledger domain validation and
 * the event-log projection run inside the synchronous `commitGated` stage on
 * the same connection/transaction. Storage owns the two state rows, frame
 * members, commit records and after-hash readback.
 */

import {
  canonicalHash,
  canonicalJsonText,
  compareUtf8,
  hashUtf8,
  isHash,
  isId,
  isJsonObject,
  isJsonValue,
  isSourceRef,
  newId,
  parseVersionBinding,
  validateJournalEvent,
  type ErrorEnvelope,
  type Hash,
  type Id,
  type JsonObject,
  type JsonValue,
  type LiveReadTx,
  type Result,
  type SourceRef,
  type VersionBinding
} from "@evoplug/core";
import {
  factVerificationEventKey,
  validateFactVerificationCommit,
  type FactVerificationCommitImages,
  type FactVerificationRecordedPayloadV2,
  type LedgerCommitOutcome,
  type LedgerVerificationCommitPort,
  type VerificationCommitInput
} from "@evoplug/ledger";
import {
  collectStateRowBlobHashes,
  createFndFactVerificationCommitPort,
  validateStateRowSchema,
  type FndVerificationPlan,
  type JournalAppendResult,
  type SqlRow,
  type Tx
} from "@evoplug/storage";

const STATE_FACT_SCHEMA = "rsi.state_fact_row/1" as const;
const FACT_VERIFICATION_SCHEMA = "rsi.fact_verification_row/1" as const;

export interface VerificationScopeGuard {
  readCurrentBindingSync(input: {
    readonly task_id: Id<"task">;
    readonly branch_id: Id<"br">;
  }): Result<VersionBinding, ErrorEnvelope>;
}

export interface FactVerificationCommitOptions {
  readonly store: ReturnType<typeof createFndFactVerificationCommitPort>;
  /**
   * Reads the actual scope on the same shared connection the storage gate has
   * locked. It is called only inside the synchronous stage.
   */
  readonly scope_guard?: VerificationScopeGuard;
  /**
   * Kernel-private selector guard. It runs inside the same Storage stage,
   * immediately before the plan is returned, so plan/issue/requirement/source
   * and observed root/file state are rechecked without an await.
   */
  readonly precommit?: (tx: LiveReadTx) => Result<void, ErrorEnvelope>;
}

interface TriggerRow extends SqlRow {
  readonly event_id: string;
  readonly task_id: string | null;
  readonly branch_id: string | null;
  readonly host_id: string;
  readonly config_space: string;
  readonly session_id: string;
  readonly trigger_axis: string;
  readonly trigger_root_event_id: string | null;
  readonly trigger_depth: number;
  readonly correlation_id: string;
}

interface VerificationSnapshot {
  readonly payload: JsonObject;
  readonly binding: VersionBinding;
  readonly fact_id: Id<"fact">;
  readonly verifier_ref: SourceRef;
  readonly event_id: Id<"ev">;
  readonly trigger_event_id: Id<"ev">;
  readonly expected_row_version?: number;
  readonly state_fact_after: JsonObject;
  readonly verification_row: JsonObject;
  readonly content_hash: Hash;
  readonly verified_at: number;
}

function schemaError(path: string): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_SCHEMA",
    category: "schema",
    retryable: false,
    side_effect: "none",
    message_key: "error.schema.invalid",
    details: { kind: "field", path, rule: "invalid" },
    stage: "schema_validate",
    trace_id: newId("ipc")
  };
}

function rowSchemaError(path: string): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_STATE_ROW_SCHEMA",
    category: "schema",
    retryable: false,
    side_effect: "none",
    message_key: "error.storage.state_row_schema_invalid",
    details: { kind: "field", path, rule: "invalid" },
    stage: "storage.state_row",
    trace_id: newId("ipc")
  };
}

function lineageError(): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_EVENT_TRIGGER_LINEAGE",
    category: "conflict",
    retryable: false,
    side_effect: "none",
    message_key: "error.event.trigger_lineage",
    details: { kind: "none" },
    stage: "event_trigger_lineage",
    trace_id: newId("ipc")
  };
}

function bindingError(): ErrorEnvelope {
  return {
    schema_version: "rsi.error/1",
    code: "E_VERSION_BINDING",
    category: "version",
    retryable: false,
    side_effect: "none",
    message_key: "error.version.binding",
    details: { kind: "none" },
    stage: "binding",
    trace_id: newId("ipc")
  };
}

function staleVersionError(expected: number, actual: number): ErrorEnvelope {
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

function sameBinding(left: VersionBinding, right: VersionBinding): boolean {
  return (
    left.task_id === right.task_id &&
    left.branch_id === right.branch_id &&
    left.input_epoch === right.input_epoch &&
    left.goal_version === right.goal_version &&
    left.config_version === right.config_version &&
    left.watermark === right.watermark
  );
}

function bindingAsJson(binding: VersionBinding): JsonValue {
  return {
    task_id: binding.task_id,
    branch_id: binding.branch_id,
    input_epoch: binding.input_epoch,
    goal_version: binding.goal_version,
    config_version: binding.config_version,
    watermark: binding.watermark
  };
}

function safeJsonObject(path: string, value: unknown): Result<JsonObject, ErrorEnvelope> {
  try {
    if (!isJsonValue(value) || !isJsonObject(value)) {
      return { ok: false, status: "rejected", error: rowSchemaError(path) };
    }
    const text = canonicalJsonText(value);
    const parsed: unknown = JSON.parse(text);
    if (!isJsonObject(parsed)) {
      return { ok: false, status: "rejected", error: rowSchemaError(path) };
    }
    return { ok: true, status: "ok", value: parsed };
  } catch {
    return { ok: false, status: "rejected", error: rowSchemaError(path) };
  }
}

function safePayload(path: string, value: unknown): Result<JsonObject, ErrorEnvelope> {
  try {
    if (!isJsonValue(value) || !isJsonObject(value)) {
      return { ok: false, status: "rejected", error: schemaError(path) };
    }
    const text = canonicalJsonText(value);
    const parsed: unknown = JSON.parse(text);
    if (!isJsonObject(parsed)) {
      return { ok: false, status: "rejected", error: schemaError(path) };
    }
    return { ok: true, status: "ok", value: parsed };
  } catch {
    return { ok: false, status: "rejected", error: schemaError(path) };
  }
}

function admit(input: VerificationCommitInput): Result<VerificationSnapshot, ErrorEnvelope> {
  try {
    if (!isJsonObject(input as unknown)) {
      return { ok: false, status: "rejected", error: schemaError("input") };
    }
    const payload = safePayload("payload", input.payload);
    if (!payload.ok) return payload;
    const stateFactAfter = safeJsonObject("state_fact_after", input.state_fact_after);
    if (!stateFactAfter.ok) return stateFactAfter;
    const verificationRow = safeJsonObject(
      "fact_verification_row",
      input.fact_verification_row
    );
    if (!verificationRow.ok) return verificationRow;

    const bindingResult = parseVersionBinding(input.binding);
    if (!bindingResult.ok) {
      return { ok: false, status: "rejected", error: schemaError("binding") };
    }
    if (!isId(input.fact_id, "fact") ||
        !isSourceRef(input.verifier_ref) ||
        !isId(input.event_id, "ev") ||
        !isId(input.trigger_event_id, "ev")) {
      return { ok: false, status: "rejected", error: schemaError("input_identity") };
    }
    const contentHash = payload.value["content_hash"];
    const verifiedAt = payload.value["verified_at"];
    if (typeof contentHash !== "string" || !isHash(contentHash) ||
        typeof verifiedAt !== "number" || !Number.isSafeInteger(verifiedAt) || verifiedAt < 0) {
      return { ok: false, status: "rejected", error: schemaError("payload_timestamp_or_hash") };
    }
    if (input.expected_row_version !== undefined &&
        (!Number.isSafeInteger(input.expected_row_version) || input.expected_row_version < 1)) {
      return { ok: false, status: "rejected", error: schemaError("expected_row_version") };
    }
    return {
      ok: true,
      status: "ok",
      value: {
        payload: payload.value,
        binding: bindingResult.value,
        fact_id: input.fact_id,
        verifier_ref: input.verifier_ref,
        event_id: input.event_id,
        trigger_event_id: input.trigger_event_id,
        ...(input.expected_row_version === undefined
          ? {}
          : { expected_row_version: input.expected_row_version }),
        state_fact_after: stateFactAfter.value,
        verification_row: verificationRow.value,
        content_hash: contentHash,
        verified_at: verifiedAt
      }
    };
  } catch {
    return { ok: false, status: "rejected", error: schemaError("input_admission") };
  }
}

function currentScope(
  options: FactVerificationCommitOptions,
  tx: LiveReadTx,
  snapshot: VerificationSnapshot
): Result<VersionBinding, ErrorEnvelope> {
  if (options.scope_guard === undefined) {
    const receipt = tx.get<SqlRow>(
      "SELECT value FROM schema_meta WHERE key = 'receipt_seq'"
    );
    const receiptValue = receipt === null ? undefined : receipt["value"];
    const watermark = typeof receiptValue === "string" ? Number(receiptValue) : 0;
    if (!Number.isSafeInteger(watermark) || watermark !== snapshot.binding.watermark) {
      return { ok: false, status: "rejected", error: bindingError() };
    }
    return { ok: true, status: "ok", value: snapshot.binding };
  }
  const read = options.scope_guard.readCurrentBindingSync({
    task_id: snapshot.binding.task_id,
    branch_id: snapshot.binding.branch_id
  });
  if (!read.ok) return read;
  if (!sameBinding(read.value, snapshot.binding)) {
    return { ok: false, status: "rejected", error: bindingError() };
  }
  return read;
}

function buildPlan(
  options: FactVerificationCommitOptions,
  tx: LiveReadTx,
  snapshot: VerificationSnapshot
): Result<FndVerificationPlan, ErrorEnvelope> {
  const trigger = tx.get<TriggerRow>(
    `SELECT event_id, task_id, branch_id, host_id, config_space, session_id,
            trigger_axis, trigger_root_event_id, trigger_depth, correlation_id
       FROM event_log WHERE event_id = :event_id`,
    { event_id: snapshot.trigger_event_id }
  );
  if (trigger === null ||
      trigger.task_id !== snapshot.binding.task_id ||
      trigger.branch_id !== snapshot.binding.branch_id) {
    return { ok: false, status: "rejected", error: lineageError() };
  }
  const scope = currentScope(options, tx, snapshot);
  if (!scope.ok) return scope;

  const before = tx.get<SqlRow>(
    "SELECT * FROM state_fact WHERE fact_id = :fact_id",
    { fact_id: snapshot.fact_id }
  );
  if (before === null) {
    return { ok: false, status: "rejected", error: rowSchemaError("state_fact_before") };
  }
  const beforeGuard = safeJsonObject("state_fact_before", before);
  if (!beforeGuard.ok) return beforeGuard;
  const beforeSchema = validateStateRowSchema(STATE_FACT_SCHEMA, beforeGuard.value);
  if (!beforeSchema.ok) return { ok: false, status: "rejected", error: beforeSchema.error };
  const afterSchema = validateStateRowSchema(STATE_FACT_SCHEMA, snapshot.state_fact_after);
  if (!afterSchema.ok) return { ok: false, status: "rejected", error: afterSchema.error };
  const verificationSchema = validateStateRowSchema(
    FACT_VERIFICATION_SCHEMA,
    snapshot.verification_row
  );
  if (!verificationSchema.ok) {
    return { ok: false, status: "rejected", error: verificationSchema.error };
  }

  const beforeVersion = beforeGuard.value["row_version"];
  if (typeof beforeVersion !== "number" || !Number.isSafeInteger(beforeVersion) ||
      beforeVersion < 1) {
    return { ok: false, status: "rejected", error: rowSchemaError("state_fact_before.row_version") };
  }
  if (snapshot.expected_row_version !== undefined &&
      snapshot.expected_row_version !== beforeVersion) {
    return {
      ok: false,
      status: "conflict",
      error: staleVersionError(snapshot.expected_row_version, beforeVersion)
    };
  }

  const payloadText = canonicalJsonText(snapshot.payload);
  const payloadHash = hashUtf8(payloadText);
  const isInternal =
    trigger.trigger_axis === "internal_evaluator" ||
    trigger.trigger_axis === "internal_review";
  const lineageRoot = isInternal ? trigger.trigger_root_event_id : trigger.event_id;
  const lineageDepth = isInternal ? trigger.trigger_depth + 1 : 1;
  if (lineageRoot === null) {
    return { ok: false, status: "rejected", error: lineageError() };
  }
  const verifiedAt = snapshot.verified_at;
  const eventKey = factVerificationEventKey({
    fact_id: snapshot.fact_id,
    verifier_ref: snapshot.verifier_ref,
    content_hash: snapshot.content_hash
  });
  const internalEvent: JsonObject = {
    schema_version: "rsi.fact_verification_event/1",
    event_id: snapshot.event_id,
    event_key: eventKey,
    event_type: "fact_verification.recorded",
    occurred_at: verifiedAt,
    received_at: verifiedAt,
    host_id: trigger.host_id,
    config_space: trigger.config_space,
    session_id: trigger.session_id,
    binding: bindingAsJson(snapshot.binding),
    origin: "system",
    origin_basis: "explicit_event",
    human_attestation: null,
    trigger_lineage: {
      axis: "internal_evaluator",
      root_event_id: lineageRoot,
      depth: lineageDepth
    },
    correlation_id: trigger.correlation_id,
    parent_event_id: snapshot.trigger_event_id,
    input_id: null,
    run_id: null,
    input_epoch: null,
    source_seq: null,
    call_id: null,
    content_ref: null,
    content_hash: null,
    content_bytes: null,
    payload: snapshot.payload,
    payload_hash: payloadHash
  };

  const factBlobs = collectStateRowBlobHashes(STATE_FACT_SCHEMA, snapshot.state_fact_after);
  if (!factBlobs.ok) return { ok: false, status: "rejected", error: factBlobs.error };
  const verificationBlobs = collectStateRowBlobHashes(
    FACT_VERIFICATION_SCHEMA,
    snapshot.verification_row
  );
  if (!verificationBlobs.ok) {
    return { ok: false, status: "rejected", error: verificationBlobs.error };
  }
  const blobHashes = [...new Set([...factBlobs.value, ...verificationBlobs.value])].sort(
    compareUtf8
  );
  let schemaOk = false;
  try {
    schemaOk = validateJournalEvent({
      schema_version: "rsi.journal_event/1",
      event: internalEvent,
      event_hash: canonicalHash(internalEvent),
      blob_hashes: blobHashes
    });
  } catch {
    schemaOk = false;
  }
  if (!schemaOk) {
    return { ok: false, status: "rejected", error: schemaError("journal_event") };
  }

  // The journal schema above proves the closed /2 payload before this typed use.
  const payload = snapshot.payload as unknown as FactVerificationRecordedPayloadV2;
  const domainInput: FactVerificationCommitImages = {
    payload,
    binding: snapshot.binding,
    fact_id: snapshot.fact_id,
    verifier_ref: snapshot.verifier_ref,
    event_id: snapshot.event_id,
    state_fact_before: beforeGuard.value,
    state_fact_after: snapshot.state_fact_after,
    verification_row: snapshot.verification_row,
    ...(snapshot.expected_row_version === undefined
      ? {}
      : { expected_row_version: snapshot.expected_row_version })
  };
  const domain = validateFactVerificationCommit(domainInput);
  if (!domain.ok) return { ok: false, status: domain.status, error: domain.error };

  const guarded = options.precommit?.(tx);
  if (guarded !== undefined && !guarded.ok) {
    return { ok: false, status: guarded.status, error: guarded.error };
  }

  return {
    ok: true,
    status: "ok",
    value: {
      internal_event: internalEvent,
      state_fact_after: snapshot.state_fact_after,
      fact_verification_row: snapshot.verification_row,
      project: (projectTx: Tx, receipt: JournalAppendResult) => {
        projectTx.prepare(
          `INSERT INTO event_log (
             event_id, event_key, commit_seq, journal_id, event_type, occurred_at,
             received_at, origin, origin_basis, human_attestation_json, trigger_axis,
             trigger_root_event_id, trigger_depth, host_id, config_space, session_id,
             task_id, branch_id, input_id, run_id, input_epoch, goal_version,
             config_version, watermark, source_seq, correlation_id, parent_event_id,
             call_id, content_ref, content_hash, content_bytes, payload_hash, payload_text
           ) VALUES (
             :event_id, :event_key, :commit_seq, :journal_id, 'fact_verification.recorded',
             :occurred_at, :received_at, 'system', 'explicit_event', NULL,
             'internal_evaluator', :trigger_root_event_id, :trigger_depth, :host_id,
             :config_space, :session_id, :task_id, :branch_id, NULL, NULL, NULL,
             :goal_version, :config_version, :watermark, NULL, :correlation_id,
             :parent_event_id, NULL, NULL, NULL, NULL, :payload_hash, :payload_text
           )`
        ).run({
          event_id: snapshot.event_id,
          event_key: eventKey,
          commit_seq: receipt.first_commit_seq,
          journal_id: receipt.journal_id,
          occurred_at: verifiedAt,
          received_at: verifiedAt,
          trigger_root_event_id: lineageRoot,
          trigger_depth: lineageDepth,
          host_id: trigger.host_id,
          config_space: trigger.config_space,
          session_id: trigger.session_id,
          task_id: snapshot.binding.task_id,
          branch_id: snapshot.binding.branch_id,
          goal_version: snapshot.binding.goal_version,
          config_version: snapshot.binding.config_version,
          watermark: snapshot.binding.watermark,
          correlation_id: trigger.correlation_id,
          parent_event_id: snapshot.trigger_event_id,
          payload_hash: payloadHash,
          payload_text: payloadText
        });
      }
    }
  };
}

function mapOutcome(outcome: Awaited<
  ReturnType<FactVerificationCommitOptions["store"]["commitGated"]>
>): LedgerCommitOutcome {
  if (outcome.ok && outcome.commit_state === "committed") {
    return {
      ok: true,
      commit_state: "committed",
      receipt: {
        batch_hash: outcome.receipt.batch_hash,
        first_commit_seq: outcome.receipt.first_commit_seq,
        last_commit_seq: outcome.receipt.last_commit_seq
      }
    };
  }
  if (!outcome.ok) {
    return {
      ok: false,
      commit_state:
        outcome.commit_state === "not_written"
          ? "not_written"
          : "unknown_recovery_required",
      error: outcome.error
    };
  }
  return { ok: false, commit_state: "not_written", error: schemaError("commit_outcome") };
}

export function createFactVerificationCommitPort(
  options: FactVerificationCommitOptions
): LedgerVerificationCommitPort {
  return {
    async commitVerification(
      input: VerificationCommitInput
    ): Promise<LedgerCommitOutcome> {
      const admitted = admit(input);
      if (!admitted.ok) {
        return { ok: false, commit_state: "not_written", error: admitted.error };
      }
      const outcome = await options.store.commitGated({
        binding: admitted.value.binding,
        stage: (tx) => buildPlan(options, tx, admitted.value)
      });
      return mapOutcome(outcome);
    }
  };
}
