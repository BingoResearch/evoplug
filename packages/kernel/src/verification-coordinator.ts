/**
 * Kernel-private verification coordinator.
 *
 * Caller supplies only committed identifiers. The selector reader derives the
 * actual plan/question/issue/requirement/source/fact; the fixed checker performs
 * the second complete read; FactService performs the accepted FND commit. The
 * precommit closure re-reads the metadata and observed IO guard inside the
 * Storage live stage, without renewing the original deadline.
 */

import {
  canonicalHash,
  isJsonValue,
  isRecord,
  makeErrorEnvelope,
  type ErrorEnvelope,
  type LiveReadTx,
  type Result
} from "@evoplug/core";
import {
  FactService,
  type LedgerPorts,
  type VerifierRegistryView
} from "@evoplug/ledger";
import type { SqlRow } from "@evoplug/storage";

import {
  ARTIFACT_CHECKER_ID,
  ARTIFACT_CHECKER_METHOD,
  remainingDeadline,
  type CheckerObservation
} from "./verification-artifact-checker.js";
import type { SelectedPlanQuestion, SelectorVerifyInput } from "./verification-selector-reader.js";
import {
  createFactVerificationCommitPort,
  type VerificationScopeGuard
} from "./fact-verification-commit.js";
import type { RootRegistryResolver } from "./root-registry.js";
import { fieldError } from "./errors.js";

export interface VerificationCoordinatorDeps {
  readonly selector: {
    select(input: SelectorVerifyInput): Promise<Result<SelectedPlanQuestion, ErrorEnvelope>>;
  };
  readonly checker: {
    check(input: {
      readonly selection: SelectedPlanQuestion;
      readonly deadline_at_monotonic_ms: number;
      readonly signal?: AbortSignal;
    }): Promise<Result<CheckerObservation, ErrorEnvelope>>;
  };
  readonly ledgerPorts: LedgerPorts;
  readonly store: ReturnType<typeof import("@evoplug/storage").createFndFactVerificationCommitPort>;
  readonly scope_guard: VerificationScopeGuard;
  readonly roots: Pick<RootRegistryResolver, "resolveSync">;
  readonly monotonic?: () => number;
}

const VERIFY_BUDGET_MS = 2_000;
const ALLOWED_INPUT_KEYS = new Set([
  "plan_id",
  "expected_plan_hash",
  "question_key",
  "fact_id",
  "expected_row_version",
  "trigger_event_id",
  "signal"
]);

function guardFailure(path: string, rule: string, category: "schema" | "version" = "version"): ErrorEnvelope {
  return makeErrorEnvelope({
    code: category === "version" ? "E_VERSION_BINDING" : "E_SCHEMA",
    category,
    message_key: category === "version" ? "error.version.binding" : "error.schema.invalid",
    stage: "verification_precommit",
    retryable: false,
    side_effect: "none",
    details:
      category === "version"
        ? { kind: "version", expected: "selected_snapshot", actual: rule }
        : { kind: "field", path, rule }
  });
}

function reject<T>(error: ErrorEnvelope): Result<T, ErrorEnvelope> {
  return { ok: false, status: "rejected", error };
}

function hasOnlyAllowedKeys(input: SelectorVerifyInput): boolean {
  return Object.keys(input as unknown as Record<string, unknown>).every((key) =>
    ALLOWED_INPUT_KEYS.has(key)
  );
}

export function createVerificationCoordinator(deps: VerificationCoordinatorDeps): {
  verify(input: SelectorVerifyInput): Promise<Result<VerifierRegistryView, ErrorEnvelope>>;
} {
  const monotonic = deps.monotonic ?? (() => performance.now());
  return {
    async verify(input) {
      if (!hasOnlyAllowedKeys(input)) {
        return reject(guardFailure("input", "extra_authority", "schema"));
      }
      const deadlineAt = monotonic() + VERIFY_BUDGET_MS;
      const selection = await deps.selector.select(input);
      if (!selection.ok) return selection;
      if (remainingDeadline(deadlineAt, monotonic) === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      const observed = await deps.checker.check({
        selection: selection.value,
        deadline_at_monotonic_ms: deadlineAt,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      if (!observed.ok) return observed;
      if (remainingDeadline(deadlineAt, monotonic) === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      const trigger = await deps.ledgerPorts.events.getEvent(input.trigger_event_id);
      if (!trigger.ok) return trigger;
      if (remainingDeadline(deadlineAt, monotonic) === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      if (
        trigger.value === null ||
        trigger.value.task_id !== selection.value.binding.task_id ||
        trigger.value.branch_id !== selection.value.binding.branch_id
      ) {
        return reject(guardFailure("trigger_event", "committed_trigger_required", "version"));
      }
      const request: Parameters<FactService["verifyFact"]>[0] = {
        schema_version: "rsi.verify_fact/1",
        fact_id: selection.value.fact.fact_id,
        session_id: trigger.value.session_id,
        trigger_event_id: input.trigger_event_id,
        expected_row_version: input.expected_row_version,
        binding: selection.value.binding,
        verifier_ref: observed.value.checker_ref,
        verifier_id: ARTIFACT_CHECKER_ID,
        verifier_kind: "artifact_check",
        method_ref: ARTIFACT_CHECKER_METHOD,
        reservation_ids: [],
        requirement_ids: [selection.value.requirement.requirement_id],
        proposition_ids: [selection.value.proposition_key],
        effect: observed.value.capture_matched
          ? observed.value.expected_matched
            ? "supports"
            : "violates"
          : "unknown",
        artifact_version: selection.value.fact.artifact_version,
        source_ids: [...observed.value.source_ids].sort(),
        source_refs: [...observed.value.source_refs].sort(),
        result: observed.value.capture_matched
          ? observed.value.expected_matched
            ? "verified"
            : "contradicted"
          : "unknown"
      };

      const precommit = (tx: LiveReadTx): Result<void, ErrorEnvelope> => {
        const remaining = remainingDeadline(deadlineAt, monotonic);
        if (remaining === null) return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
        const checkSync = observed.value.observed.checkSync();
        if (!checkSync.ok) return checkSync;

        const root = deps.roots.resolveSync({
          root_id: observed.value.root.root_id,
          request_id: `req:verification-precommit:${selection.value.fact.fact_id}`,
          deadline_ms: remaining,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        });
        if (!root.ok) return root;
        if (
          root.value.root_registration_hash !== observed.value.root.root_registration_hash ||
          root.value.root_identity_pin.identity_kind !== observed.value.root.identity_pin.identity_kind ||
          root.value.root_identity_pin.device_id !== observed.value.root.identity_pin.device_id ||
          root.value.root_identity_pin.file_id !== observed.value.root.identity_pin.file_id
        ) {
          return reject(guardFailure("root", "observed_root_changed"));
        }

        const planRow = tx.get<SqlRow>(
          "SELECT plan_id, plan_hash, issue_id, issue_version FROM question_plan WHERE plan_id = :plan_id",
          { plan_id: selection.value.plan.plan_id }
        );
        const planState = tx.get<SqlRow>(
          "SELECT state, plan_hash FROM plan_state WHERE plan_id = :plan_id ORDER BY state_seq DESC LIMIT 1",
          { plan_id: selection.value.plan.plan_id }
        );
        if (
          planRow === null ||
          planState === null ||
          String(planRow["plan_hash"]) !== selection.value.plan.plan_hash ||
          String(planState["state"]) !== "active" ||
          String(planState["plan_hash"]) !== selection.value.plan.plan_hash
        ) {
          return reject(guardFailure("plan", "current_active_plan_required"));
        }
        const issue = tx.get<SqlRow>(
          "SELECT issue_version, state FROM issue_projection WHERE issue_id = :issue_id",
          { issue_id: selection.value.issue.issue_id }
        );
        if (
          issue === null ||
          Number(issue["issue_version"]) !== selection.value.issue.issue_version ||
          String(issue["state"]) !== selection.value.issue.state
        ) {
          return reject(guardFailure("issue", "current_version_state_required"));
        }
        const head = tx.get<SqlRow>(
          "SELECT revision, status FROM requirement_head WHERE requirement_id = :requirement_id",
          { requirement_id: selection.value.requirement.requirement_id }
        );
        if (
          head === null ||
          Number(head["revision"]) !== selection.value.requirement.revision ||
          String(head["status"]) !== "active"
        ) {
          return reject(guardFailure("requirement_head", "current_active_revision_required"));
        }
        const sources = tx.all<SqlRow>(
          `SELECT source_event_id, source_ref FROM requirement_source
            WHERE requirement_id = :requirement_id AND requirement_revision = :revision AND role = 'original'`,
          {
            requirement_id: selection.value.requirement.requirement_id,
            revision: selection.value.requirement.revision
          }
        );
        const source = sources.length === 1 ? sources[0] : undefined;
        if (
          source === undefined ||
          String(source["source_event_id"]) !== selection.value.source_event_id
        ) {
          return reject(guardFailure("requirement_source", "current_source_required"));
        }
        const requirementRow = tx.get<SqlRow>(
          `SELECT acceptance_json FROM requirement
            WHERE requirement_id = :requirement_id AND revision = :revision`,
          {
            requirement_id: selection.value.requirement.requirement_id,
            revision: selection.value.requirement.revision
          }
        );
        if (requirementRow === null) {
          return reject(guardFailure("requirement", "typed_acceptance_required"));
        }
        let acceptance: unknown;
        try {
          acceptance = JSON.parse(String(requirementRow["acceptance_json"]));
        } catch {
          return reject(guardFailure("requirement.acceptance", "typed_acceptance_required"));
        }
        const item = Array.isArray(acceptance)
          ? acceptance[selection.value.slot.acceptance_index]
          : null;
        if (item === undefined || !isRecord(item) || !isJsonValue(item)) {
          return reject(guardFailure("requirement.acceptance", "typed_acceptance_required"));
        }
        const fingerprint = canonicalHash({
          schema_version: "rsi.verification_criterion_fingerprint/1",
          requirement_id: selection.value.requirement.requirement_id,
          requirement_revision: selection.value.requirement.revision,
          source_id: selection.value.slot.source_id,
          acceptance_index: selection.value.slot.acceptance_index,
          criterion: item
        });
        if (fingerprint !== selection.value.criterion_fingerprint) {
          return reject(guardFailure("requirement.acceptance", "current_criterion_changed"));
        }
        if (input.signal?.aborted === true) {
          return reject(fieldError("signal", "aborted", "E_CANCELLED"));
        }
        if (remainingDeadline(deadlineAt, monotonic) === null) {
          return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
        }
        return { ok: true, status: "ok", value: undefined };
      };

      const ports: LedgerPorts = {
        ...deps.ledgerPorts,
        verificationCommit: createFactVerificationCommitPort({
          store: deps.store,
          scope_guard: deps.scope_guard,
          precommit
        })
      };
      const facts = new FactService(ports);
      return facts.verifyFact(request);
    }
  };
}
