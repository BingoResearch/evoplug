/**
 * Kernel-private selector reader for one plan question.
 *
 * Reads the actual active plan/lifecycle, issue, current Ledger head revision,
 * typed acceptance criterion, canonical acceptance slot, requirement source
 * event and captured code fact. It does not accept caller-supplied authority,
 * roots, paths, hashes, session or verdict.
 */

import {
  canonicalHash,
  isContentKey,
  makeErrorEnvelope,
  type ContentKey,
  type ErrorEnvelope,
  type Hash,
  type Id,
  type Result
} from "@evoplug/core";
import {
  acceptanceSlots,
  planHash,
  type AcceptanceSlotDescriptor,
  type Issue,
  type PlannedQuestion,
  type QuestionPlan,
  type QuestionPlanner
} from "@evoplug/core/evidence";
import type {
  LedgerProjectionReadPort,
  LedgerReadService,
  LedgerRequirementRow,
  RequirementSourceStateRow,
  StateFactView
} from "@evoplug/ledger";

import type { OnlineQuestionTemplateRegistry } from "./online-pipeline.js";
import type { VerificationScopeGuard } from "./fact-verification-commit.js";
import { fieldError } from "./errors.js";

export interface SelectorVerifyInput {
  readonly plan_id: string;
  readonly expected_plan_hash: Hash;
  readonly question_key: string;
  readonly fact_id: Id<"fact">;
  readonly expected_row_version: number;
  readonly trigger_event_id: Id<"ev">;
  readonly signal?: AbortSignal;
}

export interface SelectedPlanQuestion {
  readonly plan: QuestionPlan;
  readonly question: PlannedQuestion;
  readonly proposition_key: ContentKey;
  readonly issue: Issue;
  readonly requirement: LedgerRequirementRow;
  readonly acceptance: Extract<
    LedgerRequirementRow["acceptance"][number],
    { readonly kind: "artifact_check" }
  >;
  readonly slot: AcceptanceSlotDescriptor;
  readonly template: OnlineQuestionTemplateRegistry["templates"][number];
  readonly source_event_id: Id<"ev">;
  readonly source_fingerprint: Hash;
  readonly criterion_fingerprint: Hash;
  readonly fact: StateFactView;
  readonly binding: import("@evoplug/core").VersionBinding;
}

export interface VerificationSelectorReaderDeps {
  readonly planner: QuestionPlanner;
  readonly registry: OnlineQuestionTemplateRegistry;
  readonly ledger: Pick<LedgerReadService, "readEvidenceLedger" | "readFacts">;
  readonly requirement_sources: Pick<
    LedgerProjectionReadPort,
    "listRequirementSources"
  >;
  readonly scope: Pick<VerificationScopeGuard, "readCurrentBindingSync">;
}

function failure(path: string, rule: string, category: "schema" | "version" = "schema"): ErrorEnvelope {
  return makeErrorEnvelope({
    code: category === "version" ? "E_VERSION_BINDING" : "E_SCHEMA",
    category,
    message_key: category === "version" ? "error.version.binding" : "error.schema.invalid",
    stage: "verification_selector",
    retryable: false,
    side_effect: "none",
    details:
      category === "version"
        ? { kind: "version", expected: "current", actual: rule }
        : { kind: "field", path, rule }
  });
}

function reject<T>(error: ErrorEnvelope): Result<T, ErrorEnvelope> {
  return { ok: false, status: "rejected", error };
}

function sameFive(
  left: import("@evoplug/core").VersionBinding,
  right: import("@evoplug/core").VersionBinding
): boolean {
  return (
    left.task_id === right.task_id &&
    left.branch_id === right.branch_id &&
    left.input_epoch === right.input_epoch &&
    left.goal_version === right.goal_version &&
    left.config_version === right.config_version
  );
}

function activeTemplate(
  registry: OnlineQuestionTemplateRegistry,
  question: PlannedQuestion
): OnlineQuestionTemplateRegistry["templates"][number] | null {
  const matches = registry.templates.filter(
    (entry) =>
      entry.template_id === question.template_id &&
      entry.template_version === question.template_version &&
      entry.template_hash === question.template_hash
  );
  return matches.length === 1 && matches[0]?.status === "active"
    ? matches[0]
    : null;
}

function typedArtifactCriterion(
  requirement: LedgerRequirementRow,
  slot: AcceptanceSlotDescriptor
): Extract<
  LedgerRequirementRow["acceptance"][number],
  { readonly kind: "artifact_check" }
> | null {
  const item = requirement.acceptance[slot.acceptance_index];
  if (item === undefined || item.kind !== "artifact_check") return null;
  if (typeof item.path !== "string" || item.path.length === 0) return null;
  if (typeof item.expected_hash !== "string") return null;
  return item;
}

function requirementSource(
  rows: readonly RequirementSourceStateRow[],
  requirementId: string,
  revision: number
): RequirementSourceStateRow | null {
  const matches = rows.filter(
    (row) =>
      row.requirement_id === requirementId &&
      row.requirement_revision === revision &&
      row.role === "original"
  );
  return matches.length === 1 ? matches[0] ?? null : null;
}

export function createVerificationSelectorReader(
  deps: VerificationSelectorReaderDeps
): {
  select(input: SelectorVerifyInput): Promise<Result<SelectedPlanQuestion, ErrorEnvelope>>;
} {
  return {
    async select(input) {
      if (input.signal?.aborted === true) {
        return reject(fieldError("signal", "aborted", "E_CANCELLED"));
      }
      if (
        !Number.isSafeInteger(input.expected_row_version) ||
        input.expected_row_version < 1
      ) {
        return reject(failure("expected_row_version", "positive"));
      }
      const plans = deps.planner.deps.plans;
      const issues = deps.planner.deps.issues;
      const evidence = deps.planner.deps.evidence;

      const planById = plans.getPlan(input.plan_id);
      if (planById === null) return reject(failure("plan_id", "not_found"));
      const scope = deps.scope.readCurrentBindingSync({
        task_id: planById.binding.task_id,
        branch_id: planById.binding.branch_id
      });
      if (!scope.ok) return reject(scope.error);
      if (!sameFive(scope.value, planById.binding)) {
        return reject(failure("plan.binding", "not_current_scope", "version"));
      }

      const lifecycle = plans.readPlanForAggregate({
        plan_id: input.plan_id,
        expected_plan_hash: input.expected_plan_hash,
        binding: scope.value
      });
      if (lifecycle.status === "rejected") {
        return reject(failure("plan_state", lifecycle.code, "version"));
      }
      if (lifecycle.view.plan_state !== "active") {
        return reject(failure("plan_state", lifecycle.view.plan_state, "version"));
      }
      const plan = plans.getPlan(input.plan_id);
      if (plan === null) return reject(failure("plan_id", "not_found"));
      if (
        plan.plan_hash !== input.expected_plan_hash ||
        planHash(plan) !== input.expected_plan_hash ||
        lifecycle.view.plan_hash !== input.expected_plan_hash
      ) {
        return reject(failure("plan_hash", "mismatch", "version"));
      }
      if (
        plan.registry_version !== deps.registry.registry_version ||
        plan.registry_hash !== deps.registry.registry_hash
      ) {
        return reject(failure("plan.registry", "stale_template", "version"));
      }

      const questions = plan.questions.filter(
        (question) => question.question_key === input.question_key
      );
      if (questions.length !== 1) {
        return reject(failure("question_key", "unique_required"));
      }
      const question = questions[0];
      if (question === undefined || question.requirement_ids.length === 0) {
        return reject(failure("question.requirement_ids", "non_empty"));
      }
      const propositionKey = question.proposition_id;
      if (!isContentKey(propositionKey)) {
        return reject(failure("question.proposition_id", "content_key_required"));
      }
      const template = activeTemplate(deps.registry, question);
      if (template === null) {
        return reject(failure("question.template", "active_registry_entry_required"));
      }

      const planIssue = issues.getIssue(plan.issue_id);
      if (
        planIssue === null ||
        planIssue.issue_version !== plan.issue_version ||
        !sameFive(planIssue.binding, scope.value)
      ) {
        return reject(failure("issue", "current_identity_required", "version"));
      }
      if (planIssue.state !== "open" && planIssue.state !== "needs_evidence") {
        return reject(failure("issue.state", planIssue.state));
      }

      const requirements = evidence.listRequirements({
        binding: plan.binding,
        watermark: scope.value.watermark
      });
      const slots = acceptanceSlots({
        requirement_ids: question.requirement_ids,
        requirements
      });
      const slotMatches = slots.filter((entry) => entry.slot === question.slot);
      if (slotMatches.length !== 1) {
        return reject(failure("question.slot", "canonical_slot_required"));
      }
      const slot = slotMatches[0];
      if (slot === undefined) return reject(failure("question.slot", "required"));

      const planSource = plan.sources.find(
        (source) =>
          source.source_id === slot.source_id &&
          source.requirement_ids.includes(slot.requirement_id)
      );
      if (planSource === undefined) {
        return reject(failure("plan.sources", "acceptance_source_required"));
      }

      const ledger = await deps.ledger.readEvidenceLedger({ binding: scope.value });
      if (!ledger.ok) return reject(ledger.error);
      const requirementMatches = ledger.value.requirements.filter(
        (row) =>
          row.requirement_id === slot.requirement_id && row.status === "active"
      );
      if (requirementMatches.length !== 1) {
        return reject(failure("requirement", "active_head_required", "version"));
      }
      const requirement = requirementMatches[0];
      if (requirement === undefined) {
        return reject(failure("requirement", "active_head_required", "version"));
      }
      const acceptance = typedArtifactCriterion(requirement, slot);
      if (acceptance === null) {
        return reject(failure("acceptance", "artifact_check_typed_criterion_required"));
      }

      const sources = await deps.requirement_sources.listRequirementSources({
        task_id: scope.value.task_id,
        branch_id: scope.value.branch_id,
        watermark: scope.value.watermark
      });
      if (!sources.ok) return reject(sources.error);
      const source = requirementSource(
        sources.value,
        requirement.requirement_id,
        requirement.revision
      );
      if (source === null) {
        return reject(failure("requirement_source", "single_original_required", "version"));
      }

      const facts = await deps.ledger.readFacts({
        binding: scope.value,
        fact_ids: [input.fact_id],
        kinds: ["code"]
      });
      if (!facts.ok) return reject(facts.error);
      const factMatches = facts.value.filter(
        (fact) =>
          fact.fact_id === input.fact_id &&
          fact.kind === "code" &&
          fact.subject === acceptance.path &&
          fact.binding.task_id === scope.value.task_id &&
          fact.binding.branch_id === scope.value.branch_id &&
          fact.binding.input_epoch === scope.value.input_epoch &&
          fact.binding.goal_version === scope.value.goal_version &&
          fact.binding.config_version === scope.value.config_version
      );
      if (factMatches.length !== 1) {
        return reject(failure("fact", "current_code_fact_required", "version"));
      }
      const fact = factMatches[0];
      if (
        fact === undefined ||
        typeof fact.artifact_version !== "string" ||
        fact.artifact_version.length === 0 ||
        fact.row_version !== input.expected_row_version
      ) {
        return reject(failure("fact.row_version", "expected_current_required", "version"));
      }

      const criterionFingerprint = canonicalHash({
        schema_version: "rsi.verification_criterion_fingerprint/1",
        requirement_id: requirement.requirement_id,
        requirement_revision: requirement.revision,
        source_id: slot.source_id,
        acceptance_index: slot.acceptance_index,
        criterion: acceptance
      });
      const sourceFingerprint = canonicalHash({
        schema_version: "rsi.verification_source_fingerprint/1",
        requirement_id: requirement.requirement_id,
        requirement_revision: requirement.revision,
        source_event_id: source.source_event_id,
        source_ref: source.source_ref,
        plan_source_id: planSource.source_id,
        plan_source_content_hash: planSource.content_hash
      });

      return {
        ok: true,
        status: "ok",
        value: {
          plan,
          question,
          proposition_key: propositionKey,
          issue: planIssue,
          requirement,
          acceptance,
          slot,
          template,
          source_event_id: source.source_event_id,
          source_fingerprint: sourceFingerprint,
          criterion_fingerprint: criterionFingerprint,
          fact,
          binding: scope.value
        }
      };
    }
  };
}
