import { canonicalJsonText, newId } from "@evoplug/core";
import type {
  ContentKey,
  ErrorEnvelope,
  Id,
  IdPrefix,
  MethodRef,
  Result,
  SourceRef,
  VersionBinding,
} from "@evoplug/core";
import type {
  ApplyArtifactChangeRequest,
  StateFactDraft,
  StateFactView,
  VerifyFactRequest,
  VerifierRegistryView,
} from "../domain/facts.js";
import type { FactVerificationStateRow, StateFactStateRow } from "../rows.js";
import type { LedgerPorts, VerificationCommitInput } from "../ports.js";
import { ledgerFailure, ledgerOk, schemaError } from "../errors.js";
import { stateFactRowJson, factVerificationRowJson } from "../rows.js";
import { validateStateFactDraft } from "../facts/record.js";
import {
  buildFactVerificationRow,
  buildVerificationPayload,
  decideVerificationIdempotency,
  validateVerifyFactRequest,
} from "../facts/verify.js";
import { recomputeTruthStateFromResults } from "../facts/aggregate.js";
import {
  planFactStaleness,
  type ArtifactChangeCommitResult,
} from "../facts/staleness.js";
import { validateVersionBinding } from "../validation.js";
import { commitStateRows, mapCommitOutcome, stateRowWrite } from "./commit.js";
import { isSourceRef } from "../source-ref.js";

function triggerLineageError<T>(): Result<T, ErrorEnvelope> {
  return ledgerFailure<T>({
    code: "E_EVENT_TRIGGER_LINEAGE",
    category: "schema",
    details: { kind: "none" },
    stage: "event_trigger_lineage",
  });
}

function reservationPolicyError<T>(): Result<T, ErrorEnvelope> {
  return ledgerFailure<T>({
    code: "E_BUDGET_POLICY_UNAVAILABLE",
    category: "version",
    details: { kind: "none" },
    stage: "budget_scope_read",
  });
}

/**
 * Fact write service: `recordFact`, `verifyFact` and `applyArtifactChange`
 * (DD-FND-074).
 *
 * `recordFact` writes one `state_fact` row. `verifyFact` freezes a `/2`
 * payload, appends one verification row and updates only the derived
 * `truth_state`, `verifier_ref` and `row_version` columns of the fact; the
 * creating binding F, `stale`, `stale_reason`, `artifact_version` and
 * `content_hash` are preserved byte-for-byte. `applyArtifactChange` flips the
 * independent `stale` axis when a bound artifact version is superseded.
 */
export class FactService {
  readonly #ports: LedgerPorts;

  constructor(ports: LedgerPorts) {
    this.#ports = ports;
  }

  async recordFact(draft: StateFactDraft): Promise<Result<StateFactView, ErrorEnvelope>> {
    const factId = newId("fact");
    const plan = validateStateFactDraft(draft, factId);
    if (!plan.ok) return plan;

    const commit = await commitStateRows(this.#ports, draft.binding, [
      stateRowWrite("rsi.state_fact_row/1", "insert", stateFactRowJson(plan.value.row)),
    ]);
    if (!commit.ok) return commit;
    return ledgerOk(plan.value.view);
  }

  /**
   * Write-side stale transition (DD-FND-074, design §3.2).
   *
   * Reads the facts visible under the request binding, plans which ones the
   * artifact-change trigger invalidates, and commits every after-image through
   * the journal-backed state-row port. No SQLite write bypasses the journal.
   *
   * Idempotency comes from the operation itself: an already `stale=1` fact is
   * skipped, so replaying the same trigger commits no second transition and
   * leaves `row_version` untouched.
   */
  async applyArtifactChange(
    request: ApplyArtifactChangeRequest,
  ): Promise<Result<ArtifactChangeCommitResult, ErrorEnvelope>> {
    const bindingResult = validateVersionBinding(request.binding);
    if (!bindingResult.ok) return bindingResult;
    if (
      request.cause !== "artifact_write" &&
      request.cause !== "branch_switch" &&
      request.cause !== "test_executed"
    ) {
      return schemaError<ArtifactChangeCommitResult>("cause", "closed_enum");
    }
    if (request.trigger_event_id.length === 0) {
      return schemaError<ArtifactChangeCommitResult>("trigger_event_id", "non_empty");
    }
    const seenSubjects = new Set<string>();
    for (const entry of request.observed) {
      if (entry.subject.length === 0) {
        return schemaError<ArtifactChangeCommitResult>("observed.subject", "non_empty");
      }
      if (entry.subject.includes("\u0000")) {
        return schemaError<ArtifactChangeCommitResult>("observed.subject", "no_nul");
      }
      if (seenSubjects.has(entry.subject)) {
        return schemaError<ArtifactChangeCommitResult>("observed.subject", "unique");
      }
      seenSubjects.add(entry.subject);
    }

    const rows = await this.#ports.projection.listFactRows({
      task_id: request.binding.task_id,
      branch_id: request.binding.branch_id,
      watermark: request.binding.watermark,
    });
    if (!rows.ok) return rows;

    const plan = planFactStaleness({
      trigger_event_id: request.trigger_event_id,
      cause: request.cause,
      observed: request.observed,
      facts: rows.value,
    });
    if (plan.transitions.length === 0) {
      return ledgerOk({
        transitions: plan.transitions,
        coverage_gaps: plan.coverage_gaps,
        unchanged_fact_ids: plan.unchanged_fact_ids,
        committed_batches: 0,
      });
    }

    // A state-row batch must share one six-field binding, while every fact
    // keeps its own creation binding F. Group the after-images by F and commit
    // one journal frame per distinct binding.
    const groups = new Map<
      string,
      { readonly binding: VersionBinding; readonly rows: StateFactStateRow[] }
    >();
    for (const transition of plan.transitions) {
      const row = transition.row;
      const binding: VersionBinding = {
        task_id: row.task_id,
        branch_id: row.branch_id,
        input_epoch: row.input_epoch,
        goal_version: row.goal_version,
        config_version: row.config_version,
        watermark: row.watermark,
      };
      const key = canonicalJsonText(binding as never);
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, { binding, rows: [row] });
      } else {
        group.rows.push(row);
      }
    }

    let committed = 0;
    for (const group of groups.values()) {
      const commit = await commitStateRows(
        this.#ports,
        group.binding,
        group.rows.map((row) =>
          stateRowWrite("rsi.state_fact_row/1", "update", stateFactRowJson(row)),
        ),
      );
      if (!commit.ok) return commit;
      committed += 1;
    }

    return ledgerOk({
      transitions: plan.transitions,
      coverage_gaps: plan.coverage_gaps,
      unchanged_fact_ids: plan.unchanged_fact_ids,
      committed_batches: committed,
    });
  }

  async verifyFact(
    request: VerifyFactRequest,
  ): Promise<Result<VerifierRegistryView, ErrorEnvelope>> {
    const scopePort = this.#ports.current_scope;
    const scopedResult =
      scopePort === undefined
        ? null
        : await scopePort.read({
            task_id: request.binding.task_id,
            branch_id: request.binding.branch_id,
          });
    if (scopedResult !== null && !scopedResult.ok) return scopedResult;
    const scoped = scopedResult?.value ?? null;
    if (scoped !== null) {
      const scopedBinding = validateVersionBinding(scoped);
      if (!scopedBinding.ok) return scopedBinding;
      if (
        scoped.task_id !== request.binding.task_id ||
        scoped.branch_id !== request.binding.branch_id ||
        scoped.input_epoch !== request.binding.input_epoch ||
        scoped.goal_version !== request.binding.goal_version ||
        scoped.config_version !== request.binding.config_version
      ) {
        return ledgerFailure<VerifierRegistryView>({
          code: "E_VERSION_BINDING",
          category: "version",
          details: {
            kind: "version",
            expected: "current_scope",
            actual: JSON.stringify(scoped),
          },
          stage: "binding",
        });
      }
    } else {
      const bindingResult = validateVersionBinding(request.binding);
      if (!bindingResult.ok) return bindingResult;
    }

    const effectiveBinding = scoped ?? request.binding;
    const query = {
      task_id: effectiveBinding.task_id,
      branch_id: effectiveBinding.branch_id,
      watermark: effectiveBinding.watermark,
    };
    const [factRows, verificationRows, session, branch, receipt] = await Promise.all([
      this.#ports.projection.listFactRows(query),
      this.#ports.projection.listFactVerificationRows(query),
      this.#ports.identity.getSession(request.session_id),
      this.#ports.identity.getBranch(effectiveBinding.branch_id),
      scoped === null ? this.#ports.identity.getReceiptSeq() : Promise.resolve(null),
    ]);
    if (!factRows.ok) return factRows;
    if (!verificationRows.ok) return verificationRows;
    if (!session.ok) return session;
    if (!branch.ok) return branch;
    if (receipt !== null && !receipt.ok) return receipt;

    const fact = factRows.value.find((row) => row.fact_id === request.fact_id);
    if (fact === undefined) {
      return ledgerFailure<VerifierRegistryView>({
        code: "E_VERSION_BINDING",
        category: "version",
        details: { kind: "version", expected: "existing_fact", actual: request.fact_id },
        stage: "binding",
      });
    }
    if (branch.value === null) {
      return ledgerFailure<VerifierRegistryView>({
        code: "E_VERSION_BINDING",
        category: "version",
        details: {
          kind: "version",
          expected: "existing_branch",
          actual: request.binding.branch_id,
        },
        stage: "binding",
      });
    }
    if (session.value !== null && session.value.session_id !== request.session_id) {
      return ledgerFailure<VerifierRegistryView>({
        code: "E_SUCCESS_EVIDENCE_BINDING",
        category: "version",
        details: { kind: "none" },
        stage: "success_evidence_write",
      });
    }

    const currentBinding: VersionBinding =
      scoped !== null
        ? scoped
        : {
            task_id: branch.value.task_id,
            branch_id: branch.value.branch_id,
            input_epoch: branch.value.current_input_epoch,
            goal_version: branch.value.current_goal_version,
            config_version: branch.value.current_config_version,
            watermark: receipt !== null && receipt.ok ? receipt.value : 0,
          };
    const currentReceiptSeq =
      scoped !== null ? scoped.watermark : receipt !== null && receipt.ok ? receipt.value : 0;
    const effectiveRequest: VerifyFactRequest =
      scoped === null ? request : { ...request, binding: scoped };

    const validated = validateVerifyFactRequest(effectiveRequest, {
      fact,
      current_binding: currentBinding,
      current_receipt_seq: currentReceiptSeq,
      session_branch_id: session.value?.current_branch_id ?? null,
    });
    if (!validated.ok) return validated;

    const trigger = await this.#ports.events.getEvent(effectiveRequest.trigger_event_id);
    if (!trigger.ok) return trigger;
    if (trigger.value === null) return triggerLineageError();
    if (
      trigger.value.task_id !== effectiveRequest.binding.task_id ||
      trigger.value.branch_id !== effectiveRequest.binding.branch_id
    ) {
      return triggerLineageError();
    }

    const reservations = await this.#checkReservations(effectiveRequest);
    if (!reservations.ok) return reservations;

    const existingRows = verificationRows.value.filter(
      (row) =>
        row.fact_id === effectiveRequest.fact_id &&
        row.verifier_ref === effectiveRequest.verifier_ref,
    );
    const existing = existingRows[0] ?? null;

    const payload = buildVerificationPayload(effectiveRequest, {
      verification_binding: currentBinding,
      producer_ref: fact.producer_ref,
      status: "valid",
      verified_at: this.#ports.clock.now(),
    });

    const decision = decideVerificationIdempotency({
      existing:
        existing === null
          ? null
          : {
              row: existing,
              payload_schema_version:
                existing.method_ref_json === null
                  ? "rsi.fact_verification.recorded/1"
                  : "rsi.fact_verification.recorded/2",
              stored_content_hash: existing.content_hash,
            },
      incoming_content_hash: payload.content_hash,
      incoming_is_legacy: false,
    });

    if (decision.kind === "conflict") {
      return ledgerFailure<VerifierRegistryView>(
        {
          code: "E_IDEMPOTENCY_CONFLICT",
          category: "conflict",
          details: {
            kind: "idempotency",
            key: effectiveRequest.fact_id + "\u0000" + effectiveRequest.verifier_ref,
            existing_hash: existing === null ? payload.content_hash : existing.content_hash,
            incoming_hash: payload.content_hash,
          },
          stage: "persist",
        },
        "conflict",
      );
    }
    if (decision.kind === "existing") {
      if (existing === null) {
        return schemaError<VerifierRegistryView>("verification", "existing_row_missing");
      }
      return ledgerOk(this.#verifierView(existing, payload.verification_binding));
    }
    if (fact.row_version !== effectiveRequest.expected_row_version) {
      return ledgerFailure<VerifierRegistryView>(
        {
          code: "E_STALE_VERSION",
          category: "conflict",
          details: {
            kind: "version",
            expected: String(effectiveRequest.expected_row_version),
            actual: String(fact.row_version),
          },
          stage: "persist",
        },
        "conflict",
      );
    }

    const eventId = newId("ev");
    const verificationRow = buildFactVerificationRow({
      payload,
      event_id: eventId,
      method_ref_json: canonicalJsonText({
        schema_version: payload.method_ref.schema_version,
        method_id: payload.method_ref.method_id,
        method_version: payload.method_ref.method_version,
        rule_version: payload.method_ref.rule_version,
      }),
      reservation_ids_json: canonicalJsonText([...payload.reservation_ids]),
      requirement_ids_json: canonicalJsonText([...payload.requirement_ids]),
      proposition_ids_json: canonicalJsonText([...payload.proposition_ids]),
      source_ids_json: canonicalJsonText([...payload.source_ids]),
      source_refs_json: canonicalJsonText([...payload.source_refs]),
      row_version: 1,
    });

    const derivedTruth = recomputeTruthStateFromResults([
      ...existingRows.map((row) => ({ status: row.status, result: row.result })),
      { status: "valid", result: effectiveRequest.result },
    ]);

    const stateFactAfter: StateFactStateRow = {
      ...fact,
      truth_state: derivedTruth,
      verifier_ref:
        derivedTruth === "contradicted" || derivedTruth === "verified"
          ? effectiveRequest.verifier_ref
          : fact.verifier_ref,
      row_version: fact.row_version + 1,
    };

    const commitInput: VerificationCommitInput = {
      binding: currentBinding,
      payload,
      state_fact_after: stateFactRowJson(stateFactAfter),
      fact_verification_row: factVerificationRowJson(verificationRow),
      fact_id: effectiveRequest.fact_id,
      verifier_ref: effectiveRequest.verifier_ref,
      event_id: eventId,
      trigger_event_id: effectiveRequest.trigger_event_id,
      expected_row_version: effectiveRequest.expected_row_version,
    };
    const outcome = await this.#ports.verificationCommit.commitVerification(commitInput);
    const mapped = mapCommitOutcome(outcome);
    if (!mapped.ok) return mapped;

    return ledgerOk(this.#verifierView(verificationRow, currentBinding));
  }

  async #checkReservations(request: VerifyFactRequest): Promise<Result<void, ErrorEnvelope>> {
    for (const reservationId of request.reservation_ids) {
      const reservation = await this.#ports.reservations.getReservation(reservationId);
      if (!reservation.ok) return reservation;
      if (reservation.value === null) {
        return ledgerFailure<void>({
          code: "E_VERSION_BINDING",
          category: "version",
          details: {
            kind: "version",
            expected: "existing_reservation",
            actual: reservationId,
          },
          stage: "binding",
        });
      }
      const view = reservation.value;
      if (
        view.binding.task_id !== request.binding.task_id ||
        view.binding.branch_id !== request.binding.branch_id ||
        view.binding.input_epoch !== request.binding.input_epoch ||
        view.binding.goal_version !== request.binding.goal_version ||
        view.binding.config_version !== request.binding.config_version ||
        view.binding.watermark !== request.binding.watermark
      ) {
        return ledgerFailure<void>({
          code: "E_VERSION_BINDING",
          category: "version",
          details: { kind: "version", expected: "reservation_binding", actual: reservationId },
          stage: "binding",
        });
      }
      if (view.purpose !== "verifier") return reservationPolicyError<void>();
      if (
        view.status !== "claimed" &&
        view.status !== "settled" &&
        view.status !== "unsettled"
      ) {
        return reservationPolicyError<void>();
      }
    }
    return ledgerOk<void>(undefined);
  }

  #verifierView(
    row: FactVerificationStateRow,
    binding: VersionBinding,
  ): VerifierRegistryView {
    return {
      schema_version: "rsi.fact_verification/1",
      fact_id: row.fact_id,
      event_id: row.event_id,
      verifier_ref: row.verifier_ref,
      verifier_id: row.verifier_id,
      verifier_kind: row.verifier_kind,
      method_ref: row.method_ref_json === null ? null : parseMethodRefJson(row.method_ref_json),
      reservation_ids: parseIds<"resv">(row.reservation_ids_json),
      independent: row.independent === 1,
      verification_binding: binding,
      requirement_ids: parseIds<"req">(row.requirement_ids_json),
      proposition_ids: parseContentKeys(row.proposition_ids_json),
      effect: row.effect,
      artifact_version: row.artifact_version,
      source_ids: parseStrings(row.source_ids_json),
      source_refs: parseSourceRefs(row.source_refs_json),
      result: row.result,
      status: row.status,
      verified_at: row.verified_at,
      row_version: row.row_version,
    };
  }
}

function parseStrings(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function parseIds<P extends IdPrefix>(text: string): Id<P>[] {
  return parseStrings(text) as Id<P>[];
}

function parseContentKeys(text: string): ContentKey<"propo">[] {
  return parseStrings(text) as ContentKey<"propo">[];
}

function parseSourceRefs(text: string): SourceRef[] {
  const refs: SourceRef[] = [];
  for (const value of parseStrings(text)) {
    if (isSourceRef(value)) refs.push(value);
  }
  return refs;
}

function parseMethodRefJson(text: string): MethodRef | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (
    record["schema_version"] !== "rsi.method_ref/1" ||
    typeof record["method_id"] !== "string" ||
    typeof record["method_version"] !== "string" ||
    typeof record["rule_version"] !== "string"
  ) {
    return null;
  }
  return {
    schema_version: "rsi.method_ref/1",
    method_id: record["method_id"],
    method_version: record["method_version"],
    rule_version: record["rule_version"],
  };
}
