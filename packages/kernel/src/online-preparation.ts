/**
 * Canonical preparation contracts for the online decision and delivery tail.
 *
 * This module owns only deterministic projections. Persistence remains behind
 * the existing decision and delivery ports. A missing or mismatched source is
 * returned as an evidence error; no synthetic hash or delivery is produced.
 */

import {
  canonicalHash,
  canonicalJsonText,
  compareUtf8,
  err,
  makeErrorEnvelope,
  newId,
  ok,
  sortUtf8,
  toJsonValue
} from "@evoplug/core";
import type {
  DecisionDraft,
  ErrorEnvelope,
  Hash,
  Id,
  Result,
  SourceRef,
  VersionBinding
} from "@evoplug/core";
import {
  buildDeliveryDispatchOutbox,
  type DeliveryContentCheck,
  type DeliveryOutboxEnqueue,
  type DeliveryPlan
} from "@evoplug/delivery";
import type { AnswerAggregateV2, EvidencePack } from "@evoplug/evidence";
import type { DeliveryPending, HostId, HostMode, TriggerPolicyRef } from "@evoplug/core/host";

import type { CommittedHostEvent, OnlineIssue } from "./online-pipeline.js";

const DECISION_INPUTS_PROJECTION_VERSION = "rsi.decision_inputs_projection/1" as const;
const DELIVERY_CONTENT_PROJECTION_VERSION = "rsi.delivery_content_projection/1" as const;

interface DecisionInputsProjection {
  readonly schema_version: typeof DECISION_INPUTS_PROJECTION_VERSION;
  readonly axis: string;
  readonly binding: VersionBinding;
  readonly watermark: number;
  readonly input_epoch: number;
  readonly identity: string;
  readonly value: unknown;
  readonly source_refs: readonly SourceRef[];
}

interface DecisionInputsPreparationInput {
  readonly event: CommittedHostEvent;
  readonly binding: VersionBinding;
  readonly issue: OnlineIssue;
  readonly aggregate: AnswerAggregateV2;
  /**
   * Explicit audit-only reason. Only `semantic_judge_disabled` admits an
   * aggregate whose semantic backend and capability keys are empty: no Jev
   * binding exists, but the decision and delivery audit rows still persist.
   */
  readonly audit_only_reason?: "semantic_judge_disabled";
}

/**
 * Readable material a prompt reminder renderer may use. It is part of the
 * internal projection (not the injected text) so the reminder can be rendered
 * from the same content-addressed record that the delivery row points at.
 */
export interface RequirementStatusLookup {
  readonly status: string;
  readonly origin: string;
  readonly op: string;
  readonly effective_input_epoch: number | null;
}

export type DeliveryRequirementLookup = (
  requirement_id: string
) => RequirementStatusLookup | null;

export interface DeliveryReminderMaterial {
  /** Hard only for an active requirement created by a verified human op. */
  readonly source: "user_explicit" | "unverified_constraint";
  /** User input round (`effective_input_epoch`), or null when unknown. */
  readonly turn: number | null;
  readonly requirement: {
    readonly requirement_id: string;
    readonly quote: string;
  };
  readonly evidence: readonly {
    readonly kind: string;
    readonly text: string;
  }[];
  /** Requirements still active besides the unmet one. */
  readonly still_active: readonly {
    readonly requirement_id: string;
    readonly quote: string;
  }[];
  /** True only when retrievable product evidence (files/tests/diffs) exists. */
  readonly product_evidence: boolean;
  /** Deterministic short basis used by the soft template. */
  readonly inferred_basis: string | null;
  /** Evidence hash the reminder is keyed by. */
  readonly evidence_hash: Hash;
}

/** Deterministic heuristic: requirement quotes that read as prohibitions. */
const PROHIBITION_QUOTE =
  /(不要|不得|禁止|不能|不许|do not|don't|never|must not|should not)/iu;

/**
 * Builds the readable reminder material from the pack and the ledger status of
 * each requirement. Only an `active` requirement created by a human `add` or
 * `supersede` op can produce a hard reminder; `proposed`, unknown-origin and
 * unverified constraints stay soft. `turn` is the creator op's
 * `effective_input_epoch` (the user's input round), never the receipt_seq
 * watermark, and is unknown when the requirement was inherited from an
 * ancestor branch whose input rounds are not comparable.
 */
export function buildDeliveryReminderMaterial(input: {
  readonly pack: EvidencePack;
  readonly issue: OnlineIssue;
  readonly requirement_lookup?: DeliveryRequirementLookup;
}): DeliveryReminderMaterial {
  const wanted = new Set(input.issue.requirement_ids.map(String));
  const requirements = input.pack.requirements;
  const current =
    requirements.find((requirement) => wanted.has(String(requirement.id))) ??
    requirements[0];
  const quoteOf = (requirement: EvidencePack["requirements"][number]): string =>
    typeof requirement.quote === "string" && requirement.quote.length > 0
      ? requirement.quote
      : String(requirement.id);
  const lookupOf = (id: string): RequirementStatusLookup | null =>
    input.requirement_lookup === undefined ? null : input.requirement_lookup(id);
  const currentId = current === undefined ? input.issue.issue_id : String(current.id);
  const currentStatus = lookupOf(currentId);
  const humanActive =
    currentStatus !== null &&
    currentStatus.status === "active" &&
    currentStatus.origin === "human" &&
    (currentStatus.op === "add" || currentStatus.op === "supersede");
  const evidence = input.pack.facts
    .filter((fact) => typeof fact.excerpt === "string" && fact.excerpt.trim().length > 0)
    .slice(0, 4)
    .map((fact) => ({
      kind: typeof fact.kind === "string" ? fact.kind : "unknown",
      text: fact.excerpt
    }));
  return {
    source: humanActive ? "user_explicit" : "unverified_constraint",
    turn: currentStatus?.effective_input_epoch ?? null,
    requirement: {
      requirement_id: currentId,
      quote: current === undefined
        ? (input.issue.question_text ?? input.issue.issue_id)
        : quoteOf(current)
    },
    evidence,
    still_active: requirements
      .filter((requirement) => requirement !== current)
      .filter((requirement) => {
        const status = lookupOf(String(requirement.id));
        // Only a confirmed active requirement may appear in Still active;
        // superseded/retracted/rejected rows never reach the prompt.
        return status !== null && status.status === "active";
      })
      .filter((requirement) => PROHIBITION_QUOTE.test(quoteOf(requirement)))
      .slice(0, 3)
      .map((requirement) => ({
        requirement_id: String(requirement.id),
        quote: quoteOf(requirement)
      })),
    product_evidence:
      input.pack.evidence_hash.length > 0 &&
      input.pack.facts.some(
        (fact) =>
          fact.retrievable &&
          typeof fact.excerpt === "string" &&
          fact.excerpt.trim().length > 0
      ),
    inferred_basis: humanActive
      ? null
      : `Requirement ${currentId} is ${currentStatus?.status ?? "unknown"} (created by ${
          currentStatus?.origin ?? "unknown"
        }).`,
    evidence_hash: input.pack.evidence_hash
  };
}

export interface DeliveryContentProjection {
  readonly schema_version: typeof DELIVERY_CONTENT_PROJECTION_VERSION;
  readonly binding: VersionBinding;
  readonly issue: {
    readonly issue_id: string;
    readonly issue_version: number;
    readonly requirement_ids: readonly string[];
  };
  readonly aggregate: {
    readonly aggregate_id: string;
    readonly aggregate_hash: Hash;
    readonly final_state: AnswerAggregateV2["final_state"];
    readonly final_basis: AnswerAggregateV2["final_basis"];
    readonly reason_codes: readonly string[];
  };
  readonly pack: {
    readonly pack_id: string;
    readonly pack_hash: Hash;
    readonly evidence_hash: Hash;
    readonly evidence_refs: readonly SourceRef[];
  };
  /** Readable source material for the prompt reminder renderer. */
  readonly reminder_material: DeliveryReminderMaterial;
  readonly created_at: number;
}

function evidenceError(path: string, rule: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_EVIDENCE_UNKNOWN",
    category: "source",
    message_key: "error.evidence.unknown",
    stage: "evidence_decision",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path, rule }
  });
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

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isVersionBinding(value: unknown): value is VersionBinding {
  if (typeof value !== "object" || value === null) return false;
  const binding = value as Record<string, unknown>;
  return (
    isNonEmptyText(binding["task_id"]) &&
    isNonEmptyText(binding["branch_id"]) &&
    isSafeCount(binding["input_epoch"]) &&
    isNonEmptyText(binding["goal_version"]) &&
    isNonEmptyText(binding["config_version"]) &&
    isSafeCount(binding["watermark"])
  );
}

function isPackBinding(value: unknown, binding: VersionBinding): boolean {
  if (typeof value !== "object" || value === null) return false;
  const pack = value as Record<string, unknown>;
  return (
    pack["task_id"] === binding.task_id &&
    pack["branch_id"] === binding.branch_id &&
    pack["input_epoch"] === binding.input_epoch &&
    pack["goal_version"] === binding.goal_version &&
    pack["config_version"] === binding.config_version &&
    pack["watermark"] === binding.watermark
  );
}

function hasPackBinding(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const pack = value as Record<string, unknown>;
  return (
    isNonEmptyText(pack["task_id"]) &&
    isNonEmptyText(pack["branch_id"]) &&
    isSafeCount(pack["input_epoch"]) &&
    isNonEmptyText(pack["goal_version"]) &&
    isNonEmptyText(pack["config_version"]) &&
    isSafeCount(pack["watermark"])
  );
}

function refs(values: readonly SourceRef[]): SourceRef[] {
  return [...new Set(values)].sort(compareUtf8);
}

function projection(input: {
  axis: string;
  binding: VersionBinding;
  identity: string;
  value: unknown;
  source_refs: readonly SourceRef[];
}): DecisionInputsProjection {
  return {
    schema_version: DECISION_INPUTS_PROJECTION_VERSION,
    axis: input.axis,
    binding: input.binding,
    watermark: input.binding.watermark,
    input_epoch: input.binding.input_epoch,
    identity: input.identity,
    value: input.value,
    source_refs: refs(input.source_refs)
  };
}

function axisHash(value: DecisionInputsProjection): Hash {
  return canonicalHash(toJsonValue(value));
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Admits the aggregate identity shape shared by the decision and delivery
 * guards. A fully hard-fact-only aggregate has no semantic envelope and the
 * producer records empty backend/capability keys; that identity is admitted
 * only with a complete hard proof. Mixed or partial identity is rejected.
 */
function aggregateIdentityAdmission(
  aggregate: Record<string, unknown>,
  inputKeys: Record<string, unknown>,
  backend: Record<string, unknown>,
  auditOnly: boolean
): { readonly kind: "audit_only" | "hard_fact_only" | "semantic" } | null {
  if (auditOnly) {
    return { kind: "audit_only" };
  }
  const identityValues = [
    inputKeys["capability_key"],
    inputKeys["capability_hash"],
    backend["capability_key"],
    backend["backend_key"],
    backend["scope_key"]
  ];
  const emptyIdentity = identityValues.every((value) => value === "");
  const presentIdentity = identityValues.every((value) => isNonEmptyText(value));
  const selectedEnvelopeKeys = inputKeys["selected_envelope_keys"];
  const finalBasis = aggregate["final_basis"];
  const propositionHardProof = (): boolean => {
    const hardFacts = aggregate["hard_facts"];
    const propositions = aggregate["propositions"];
    const hardFactKeys = inputKeys["hard_fact_keys"];
    if (
      !Array.isArray(hardFacts) ||
      hardFacts.length === 0 ||
      !isStringArray(hardFactKeys) ||
      hardFactKeys.length === 0 ||
      !Array.isArray(propositions) ||
      propositions.length === 0
    ) {
      return false;
    }
    const expected = new Set(hardFactKeys);
    const seen = new Set<string>();
    const referencedPropositions = new Set<string>();
    for (const entry of hardFacts) {
      if (!isRecordObject(entry)) return false;
      const factKey = entry["fact_key"];
      const requirementId = entry["requirement_id"];
      const propositionId = entry["proposition_id"];
      if (
        typeof factKey !== "string" ||
        factKey.length === 0 ||
        !expected.has(factKey) ||
        seen.has(factKey) ||
        !isNonEmptyText(requirementId) ||
        !isNonEmptyText(propositionId)
      ) {
        return false;
      }
      seen.add(factKey);
      if (entry["verified"] !== true) return false;
      const effect = entry["effect"];
      if (effect !== "supports" && effect !== "violates") return false;
      const proposition = propositions.find(
        (candidate) =>
          isRecordObject(candidate) && candidate["proposition_id"] === propositionId
      );
      if (!isRecordObject(proposition)) return false;
      referencedPropositions.add(propositionId);
      if (
        !isStringArray(proposition["requirement_ids"]) ||
        !proposition["requirement_ids"].includes(requirementId)
      ) {
        return false;
      }
      const hardEffects = proposition["hard_effects"];
      if (!isRecordObject(hardEffects)) return false;
      const effects =
        effect === "supports" ? hardEffects["supports"] : hardEffects["violates"];
      if (!isStringArray(effects) || !effects.includes(factKey)) return false;
      const resolvedBy = proposition["resolved_by"];
      if (
        effect === "supports"
          ? resolvedBy !== "hard_support"
          : resolvedBy !== "hard_violation" && resolvedBy !== "none"
      ) {
        return false;
      }
      const result = proposition["result"];
      if (
        result !==
        (effect === "supports" ? "supported_hard" : "contradicted_hard")
      ) {
        return false;
      }
      const semantic = proposition["semantic_effects"];
      if (
        !isRecordObject(semantic) ||
        !["supports", "contradicts", "unknown", "not_applicable"].every(
          (key) => isStringArray(semantic[key]) && semantic[key].length === 0
        )
      ) {
        return false;
      }
    }
    return (
      seen.size === expected.size &&
      propositions.every(
        (proposition) =>
          isRecordObject(proposition) &&
          typeof proposition["proposition_id"] === "string" &&
          referencedPropositions.has(proposition["proposition_id"])
      )
    );
  };
  const finalState = aggregate["final_state"];
  const hardFactOnly =
    (finalState === "consistent" || finalState === "inconsistent") &&
    finalBasis === "hard_fact" &&
    aggregate["coverage_complete"] === true &&
    isRecordObject(aggregate["coverage"]) &&
    aggregate["coverage"]["complete"] === true &&
    isStringArray(selectedEnvelopeKeys) &&
    selectedEnvelopeKeys.length === 0 &&
    emptyIdentity &&
    propositionHardProof();
  if (hardFactOnly) {
    return { kind: "hard_fact_only" };
  }
  if (presentIdentity) {
    // Full semantic identity is admitted exactly as the previous guard did.
    // A semantic observation may exist while hard evidence still decides the
    // final basis; no selected envelope is required for this identity branch.
    return { kind: "semantic" };
  }
  return null;
}

/**
 * Freezes the seven decision axes from the committed binding and the accepted
 * aggregate. The aggregate is the only owner-approved joined read available at
 * this boundary, so its hashes are carried into the axis preimages explicitly.
 */
export function prepareDecisionInputs(
  input: DecisionInputsPreparationInput
): Result<DecisionDraft["inputs"], ErrorEnvelope> {
  if (
    input === undefined ||
    !isVersionBinding(input.event?.binding) ||
    !isVersionBinding(input.binding) ||
    input.issue === undefined ||
    !isVersionBinding(input.aggregate?.binding)
  ) {
    return err(evidenceError("DecisionDraft.inputs.requirement_snapshot_hash", "snapshot_preimage_undefined"));
  }
  const aggregateRecord = input.aggregate as unknown as Record<string, unknown>;
  const issueRecord = input.issue as unknown as Record<string, unknown>;
  const inputKeys = aggregateRecord["input_keys"];
  const backend = aggregateRecord["backend"];
  const missing = aggregateRecord["missing"];
  // The audit-only tail has no semantic backend by construction, so its
  // capability and backend keys are empty strings rather than absent fields.
  const auditOnly = input.audit_only_reason === "semantic_judge_disabled";
  const validAggregate =
    isNonEmptyText(aggregateRecord["aggregate_id"]) &&
    isNonEmptyText(aggregateRecord["plan_id"]) &&
    isNonEmptyText(aggregateRecord["plan_hash"]) &&
    isNonEmptyText(aggregateRecord["aggregate_hash"]) &&
    isNonEmptyText(aggregateRecord["final_state"]) &&
    (isNonEmptyText(aggregateRecord["final_basis"]) || auditOnly) &&
    typeof aggregateRecord["coverage_complete"] === "boolean" &&
    isStringArray(aggregateRecord["reason_codes"]) &&
    isStringArray(aggregateRecord["evidence_refs"]) &&
    Array.isArray(missing) &&
    missing.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        isStringArray((entry as Record<string, unknown>)["source_refs"])
    ) &&
    typeof inputKeys === "object" &&
    inputKeys !== null &&
    isNonEmptyText((inputKeys as Record<string, unknown>)["pack_hash"]) &&
    isNonEmptyText((inputKeys as Record<string, unknown>)["shard_plan_key"]) &&
    isNonEmptyText((inputKeys as Record<string, unknown>)["hard_fact_snapshot_hash"]) &&
    isNonEmptyText((inputKeys as Record<string, unknown>)["hard_fact_view_hash"]) &&
    isStringArray((inputKeys as Record<string, unknown>)["hard_fact_keys"]) &&
    isStringArray((inputKeys as Record<string, unknown>)["selected_envelope_keys"]) &&
    isStringArray((inputKeys as Record<string, unknown>)["omission_keys"]) &&
    typeof backend === "object" &&
    backend !== null &&
    isNonEmptyText(issueRecord["issue_id"]) &&
    isNonEmptyText(issueRecord["issue_key"]) &&
    isNonEmptyText(issueRecord["issue_type"]) &&
    isNonEmptyText(issueRecord["state"]) &&
    isSafeCount(issueRecord["issue_version"]) &&
    isStringArray(issueRecord["requirement_ids"]);
  const identity =
    isRecordObject(inputKeys) && isRecordObject(backend)
      ? aggregateIdentityAdmission(aggregateRecord, inputKeys, backend, auditOnly)
      : null;
  if (!validAggregate || identity === null) {
    return err(evidenceError("DecisionDraft.inputs.aggregate_shape", "aggregate_shape_invalid"));
  }
  if (!sameBinding(input.binding, input.event.binding)) {
    return err(evidenceError("DecisionDraft.inputs.binding", "cross_binding"));
  }
  if (!sameBinding(input.binding, input.aggregate.binding)) {
    return err(evidenceError("DecisionDraft.inputs.aggregate", "cross_binding"));
  }
  if (input.aggregate.issue_id !== input.issue.issue_id) {
    return err(evidenceError("DecisionDraft.inputs.issue_snapshot_hash", "issue_identity"));
  }
  if (input.aggregate.input_keys.pack_hash.length === 0 || input.aggregate.aggregate_hash.length === 0) {
    return err(evidenceError("DecisionDraft.inputs", "aggregate_hash_missing"));
  }

  const sourceRefs = refs([
    ...input.aggregate.evidence_refs,
    ...input.aggregate.missing.flatMap((missing) => missing.source_refs)
  ]);
  if (sourceRefs.some((ref) => ref.length === 0)) {
    return err(evidenceError("DecisionDraft.inputs.evidence_refs", "empty_source_ref"));
  }

  const binding = input.binding;
  const common = { binding, watermark: binding.watermark, input_epoch: binding.input_epoch };
  const requirement = projection({
    ...common,
    axis: "requirements",
    identity: input.issue.issue_id,
    value: { requirement_ids: sortUtf8(input.issue.requirement_ids, (value) => value), goal_version: binding.goal_version },
    source_refs: sourceRefs
  });
  const facts = projection({
    ...common,
    axis: "facts",
    identity: input.aggregate.aggregate_id,
    value: {
      hard_fact_snapshot_hash: input.aggregate.input_keys.hard_fact_snapshot_hash,
      hard_fact_view_hash: input.aggregate.input_keys.hard_fact_view_hash,
      hard_fact_keys: sortUtf8(input.aggregate.input_keys.hard_fact_keys, (value) => value)
    },
    source_refs: sourceRefs
  });
  const feedback = projection({
    ...common,
    axis: "feedback",
    identity: input.aggregate.aggregate_id,
    value: { selected_envelope_keys: sortUtf8(input.aggregate.input_keys.selected_envelope_keys, (value) => value) },
    source_refs: sourceRefs
  });
  const constraints = projection({
    ...common,
    axis: "constraints",
    identity: input.aggregate.plan_id,
    value: {
      plan_hash: input.aggregate.plan_hash,
      shard_plan_key: input.aggregate.input_keys.shard_plan_key,
      omission_keys: sortUtf8(input.aggregate.input_keys.omission_keys, (value) => value)
    },
    source_refs: sourceRefs
  });
  const outcome = projection({
    ...common,
    axis: "outcome",
    identity: input.aggregate.aggregate_id,
    value: {
      final_state: input.aggregate.final_state,
      final_basis: input.aggregate.final_basis,
      reason_codes: sortUtf8(input.aggregate.reason_codes, (value) => value),
      aggregate_hash: input.aggregate.aggregate_hash
    },
    source_refs: sourceRefs
  });
  const budget = projection({
    ...common,
    axis: "budget",
    identity: input.aggregate.plan_id,
    value: { coverage_complete: input.aggregate.coverage_complete, pack_hash: input.aggregate.input_keys.pack_hash },
    source_refs: sourceRefs
  });
  const capability = projection({
    ...common,
    axis: "capability",
    identity: input.aggregate.backend.capability_key,
    value: {
      capability_key: input.aggregate.input_keys.capability_key,
      capability_hash: input.aggregate.input_keys.capability_hash,
      backend_key: input.aggregate.backend.backend_key
    },
    source_refs: sourceRefs
  });
  const issue = projection({
    ...common,
    axis: "issue",
    identity: input.issue.issue_id,
    value: {
      issue_key: input.issue.issue_key,
      issue_type: input.issue.issue_type,
      issue_version: input.issue.issue_version,
      state: input.issue.state
    },
    source_refs: sourceRefs
  });

  return ok({
    requirement_snapshot_hash: axisHash(requirement),
    fact_snapshot_hash: axisHash(facts),
    feedback_snapshot_hash: axisHash(feedback),
    constraint_snapshot_hash: axisHash(constraints),
    outcome_current_hash: axisHash(outcome),
    budget_state_hash: axisHash(budget),
    capability_snapshot_hash: axisHash(capability),
    issue_snapshot_hash: axisHash(issue),
    evidence_refs: sourceRefs
  });
}

export function prepareDeliveryProjection(input: {
  readonly event: CommittedHostEvent;
  readonly issue: OnlineIssue;
  readonly aggregate: AnswerAggregateV2;
  readonly pack: EvidencePack;
  readonly now: number;
  readonly expires_at: number;
  readonly priority?: number;
  readonly max_attempts?: number;
  /** Ledger status/creator lookup used to choose the reminder template. */
  readonly requirement_lookup?: DeliveryRequirementLookup;
  /**
   * Explicit audit-only reason. Only `semantic_judge_disabled` admits an
   * aggregate with a null `final_basis`: the delivery row is an audit record
   * for a tail that never dispatched, not a judged reminder.
   */
  readonly audit_only_reason?: "semantic_judge_disabled";
}): Result<{
  readonly plan: DeliveryPlan;
  readonly content: DeliveryContentCheck;
  readonly outbox: DeliveryOutboxEnqueue<"delivery.dispatch">;
  readonly projection: DeliveryContentProjection;
  readonly content_bytes: Uint8Array;
}, ErrorEnvelope> {
  if (
    input === undefined ||
    input.event === undefined ||
    input.issue === undefined ||
    input.aggregate === undefined ||
    input.pack === undefined
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare", "input_undefined"));
  }
  if (!isVersionBinding(input.event.binding) || !isVersionBinding(input.aggregate.binding)) {
    return err(evidenceError("DeliveryPipelinePort.prepare.binding", "missing"));
  }
  if (!sameBinding(input.event.binding, input.aggregate.binding)) {
    return err(evidenceError("DeliveryPipelinePort.prepare.aggregate", "cross_binding"));
  }
  if (input.pack.pack_state !== "valid") {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack", input.pack.pack_state));
  }
  if (!hasPackBinding(input.pack)) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_binding", "missing"));
  }
  if (!isPackBinding(input.pack, input.event.binding)) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_binding", "cross_binding"));
  }
  const pack = input.pack as unknown as Record<string, unknown>;
  const aggregate = input.aggregate as unknown as Record<string, unknown>;
  const aggregateKeys = aggregate["input_keys"];
  if (!isStringArray(input.issue.requirement_ids)) {
    return err(evidenceError("DeliveryPipelinePort.prepare.issue", "requirements_missing"));
  }
  if (!isNonEmptyText(pack["issue_id"])) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_issue", "missing"));
  }
  if (pack["issue_id"] !== input.issue.issue_id) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_issue", "issue_identity"));
  }
  if (
    !isNonEmptyText(pack["plan_id"]) ||
    !isNonEmptyText(pack["plan_hash"]) ||
    !isNonEmptyText(aggregate["plan_id"]) ||
    !isNonEmptyText(aggregate["plan_hash"])
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_plan", "missing"));
  }
  if (pack["plan_id"] !== aggregate["plan_id"] || pack["plan_hash"] !== aggregate["plan_hash"]) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_plan", "plan_identity"));
  }
  if (
    !isNonEmptyText(pack["pack_hash"]) ||
    !isNonEmptyText(pack["evidence_hash"]) ||
    typeof aggregateKeys !== "object" ||
    aggregateKeys === null ||
    !isNonEmptyText((aggregateKeys as Record<string, unknown>)["pack_hash"])
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_hash", "missing"));
  }
  if (pack["pack_hash"] !== (aggregateKeys as Record<string, unknown>)["pack_hash"]) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_hash", "aggregate_mismatch"));
  }
  if (
    !isNonEmptyText(aggregate["aggregate_id"]) ||
    !isNonEmptyText(aggregate["aggregate_hash"]) ||
    !isNonEmptyText(aggregate["final_state"]) ||
    (!isNonEmptyText(aggregate["final_basis"]) &&
      input.audit_only_reason !== "semantic_judge_disabled") ||
    !isStringArray(aggregate["reason_codes"])
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare.aggregate_shape", "aggregate_shape_invalid"));
  }
  const deliveryAuditOnly = input.audit_only_reason === "semantic_judge_disabled";
  const deliveryBackend = aggregate["backend"];
  if (
    !isRecordObject(aggregateKeys) ||
    !isRecordObject(deliveryBackend) ||
    aggregateIdentityAdmission(
      aggregate,
      aggregateKeys,
      deliveryBackend,
      deliveryAuditOnly
    ) === null
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare.aggregate_shape", "aggregate_shape_invalid"));
  }
  if (
    !Array.isArray(pack["requirements"]) ||
    !Array.isArray(pack["facts"]) ||
    pack["requirements"].some(
      (entry) =>
        typeof entry !== "object" ||
        entry === null ||
        !isStringArray((entry as Record<string, unknown>)["source_refs"])
    ) ||
    pack["facts"].some(
      (entry) =>
        typeof entry !== "object" ||
        entry === null ||
        !isStringArray((entry as Record<string, unknown>)["source_refs"])
    ) ||
    (pack["feedback"] !== undefined &&
      (typeof pack["feedback"] !== "object" ||
        pack["feedback"] === null ||
        !isStringArray((pack["feedback"] as Record<string, unknown>)["source_refs"])))
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare.pack_shape", "pack_shape_invalid"));
  }
  if (
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    !Number.isSafeInteger(input.expires_at) ||
    input.expires_at <= input.now
  ) {
    return err(evidenceError("DeliveryPipelinePort.prepare.expires_at", "invalid_expiry"));
  }
  const requirementIds = sortUtf8(input.issue.requirement_ids, (value) => value) as Id<"req">[];
  const evidenceRefs = refs([
    ...input.pack.requirements.flatMap((entry) => entry.source_refs),
    ...(input.pack.feedback?.source_refs ?? []),
    ...input.pack.facts.flatMap((entry) => entry.source_refs)
  ]);
  if (evidenceRefs.length === 0) {
    return err(evidenceError("DeliveryPipelinePort.prepare.evidence_refs", "missing"));
  }
  const projection: DeliveryContentProjection = {
    schema_version: DELIVERY_CONTENT_PROJECTION_VERSION,
    binding: input.event.binding,
    issue: {
      issue_id: input.issue.issue_id,
      issue_version: input.issue.issue_version,
      requirement_ids: requirementIds
    },
    aggregate: {
      aggregate_id: input.aggregate.aggregate_id,
      aggregate_hash: input.aggregate.aggregate_hash,
      final_state: input.aggregate.final_state,
      final_basis: input.aggregate.final_basis,
      reason_codes: sortUtf8(input.aggregate.reason_codes, (value) => value)
    },
    pack: {
      pack_id: input.pack.pack_id,
      pack_hash: input.pack.pack_hash,
      evidence_hash: input.pack.evidence_hash,
      evidence_refs: evidenceRefs
    },
    reminder_material: buildDeliveryReminderMaterial({
      pack: input.pack,
      issue: input.issue,
      ...(input.requirement_lookup === undefined
        ? {}
        : { requirement_lookup: input.requirement_lookup })
    }),
    created_at: input.now
  };
  const contentJson = canonicalJsonText(toJsonValue(projection));
  const contentBytes = new TextEncoder().encode(contentJson);
  const contentHash = canonicalHash(toJsonValue(projection));
  const contentRef = `blob://${contentHash}#bytes=0-${contentBytes.byteLength}` as SourceRef;
  const plan: DeliveryPlan = {
    schema_version: "rsi.delivery_plan/1",
    task_id: input.event.binding.task_id as Id<"task">,
    branch_id: input.event.binding.branch_id as Id<"br">,
    input_epoch: input.event.binding.input_epoch,
    config_version: input.event.binding.config_version,
    goal_version: input.event.binding.goal_version,
    requirement_ids: requirementIds,
    issue_id: input.issue.issue_id as Id<"issue">,
    evidence_hash: input.pack.evidence_hash,
    pack_hash: input.pack.pack_hash,
    content_hash: contentHash,
    content_ref: contentRef,
    expires_at: input.expires_at
  };
  const deliveryId = newId("del", input.now);
  const outbox = buildDeliveryDispatchOutbox({
    delivery_id: deliveryId,
    submission_attempt: 1,
    priority: input.priority ?? 0,
    max_attempts: input.max_attempts ?? 3
  });
  if (!outbox.ok || outbox.value === null) {
    return err(outbox.ok ? evidenceError("DeliveryPipelinePort.prepare.outbox", "missing") : outbox.error);
  }
  return ok({
    plan,
    content: {
      retrievable: true,
      hash_matches: true,
      delivery_id: deliveryId,
      content_bytes: contentBytes
    },
    outbox: outbox.value,
    projection,
    content_bytes: contentBytes
  });
}

/**
 * Builds the delivery pending entry that lets the runtime bridge render this
 * reminder. It is deterministic for the same delivery id + evidence hash, so a
 * retried preparation yields the same nonce and the same pending key.
 *
 * `boundary_event_ref` is the persisted trigger's source reference, not the
 * delivery blob: the bridge forwards it to the host as the boundary detail.
 */
export function buildDeliveryPending(input: {
  readonly event: CommittedHostEvent;
  readonly plan: DeliveryPlan;
  readonly delivery_id: Id<"del">;
  readonly trigger_event_id: Id<"trg">;
  readonly boundary_event_ref: SourceRef;
  readonly session_ref: string;
  readonly now: number;
}): DeliveryPending {
  const binding = input.event.binding;
  const deliveryTargetHash = canonicalHash({
    schema_version: "rsi.delivery_reminder_target/1",
    host_id: input.event.draft.host_id,
    mode: input.event.draft.mode,
    config_space: input.event.draft.config_space,
    native_session_id: input.event.draft.native_session_id,
    event_identity_key: input.event.draft.event_identity_key
  });
  const nonce = canonicalHash({
    schema_version: "rsi.delivery_reminder_nonce/1",
    delivery_id: input.delivery_id,
    evidence_hash: input.plan.evidence_hash
  });
  const pendingKey = canonicalHash({
    schema_version: "rsi.delivery_reminder_pending_key/1",
    delivery_id: input.delivery_id,
    nonce
  });
  const capabilitySnapshotHash = canonicalHash({
    schema_version: "rsi.delivery_reminder_capability_snapshot/1",
    issue_id: input.plan.issue_id,
    requirement_ids: [...input.plan.requirement_ids],
    evidence_hash: input.plan.evidence_hash
  });
  const policyRef: TriggerPolicyRef = {
    policy_id: newId("pol", input.now),
    policy_version: "delivery-reminder/1",
    policy_hash: canonicalHash({
      schema_version: "rsi.delivery_reminder_policy/1",
      trigger_event_id: input.trigger_event_id
    }),
    scope_key: canonicalHash({
      schema_version: "rsi.delivery_reminder_policy_scope/1",
      task_id: binding.task_id,
      branch_id: binding.branch_id,
      input_epoch: binding.input_epoch,
      goal_version: binding.goal_version,
      config_version: binding.config_version
    })
  };
  const origin =
    input.event.draft.origin === "user"
      ? "human"
      : input.event.draft.origin === "host"
        ? "host_auto"
        : "unknown";
  return {
    schema_version: "rsi.pending/1",
    pending_id: newId("pen", input.now),
    pending_key: pendingKey,
    kind: "delivery",
    task_id: binding.task_id,
    branch_id: binding.branch_id,
    input_epoch: binding.input_epoch,
    goal_version: binding.goal_version,
    config_version: binding.config_version,
    host_id: input.event.draft.host_id as HostId,
    mode: input.event.draft.mode as HostMode,
    config_space: input.event.draft.config_space,
    trigger_event_id: input.trigger_event_id,
    policy_ref: policyRef,
    created_at: input.now,
    updated_at: input.now,
    deadline_at: input.plan.expires_at,
    attempt: 0,
    evidence_refs: [],
    origin,
    state: "pending",
    delivery_id: String(input.delivery_id),
    session_ref: input.session_ref,
    boundary_event_ref: String(input.boundary_event_ref),
    delivery_target_hash: deliveryTargetHash,
    content_ref: input.plan.content_ref,
    content_hash: input.plan.content_hash,
    nonce,
    wait_mode: "bounded",
    capability_snapshot_hash: capabilitySnapshotHash,
    submitted_certainty: "unknown",
    inclusion_level: "unknown",
    no_blind_retry: true
  };
}
