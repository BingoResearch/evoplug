/**
 * Default QP durable prior-plan reader (Kernel-owned SQL).
 *
 * `QuestionPlanner.plan` needs every plan already persisted for an issue so a
 * rebuilt repository can supersede the previous active plan. The read is
 * scoped to the exact five-field version binding, keyset-paged by plan id, and
 * fail-closed: a missing row, a hash/scope mismatch, a non-advancing or
 * overflowing cursor, or a storage failure returns a typed error instead of an
 * empty or partial list.
 *
 * Core only declares the typed page contract; every SELECT lives here.
 */

import { err, ok, type ErrorEnvelope, type Result, type VersionBinding } from "@evoplug/core";
import {
  MAX_ISSUES_PER_DISCOVERY,
  planHash,
  qpFailure,
  type PlanLifecycleState,
  type QpPriorPlanReadPort,
  type QpPriorPlanPage,
  type QpPriorPlanRef,
  type QpWorkCursor,
  type QuestionPlanRepository
} from "@evoplug/core/evidence";
import type { SqliteConnection } from "@evoplug/storage";

interface PlanRow {
  readonly [key: string]: unknown;
  readonly plan_id: string;
  readonly plan_hash: string;
  readonly state_seq: number | null;
  readonly state: string | null;
}

const PRIOR_PLAN_SQL = `
  SELECT qp.plan_id AS plan_id,
         qp.plan_hash AS plan_hash,
         ps.state_seq AS state_seq,
         ps.state AS state
    FROM question_plan qp
    LEFT JOIN plan_state ps
      ON ps.plan_id = qp.plan_id
     AND ps.state_seq = (
       SELECT MAX(ps2.state_seq)
         FROM plan_state ps2
        WHERE ps2.plan_id = qp.plan_id
     )
   WHERE qp.issue_id = :issue_id
     AND qp.issue_key = :issue_key
     AND qp.task_id = :task_id
     AND qp.branch_id = :branch_id
     AND qp.input_epoch = :input_epoch
     AND qp.goal_version = :goal_version
     AND qp.config_version = :config_version
     AND qp.watermark <= :watermark
     AND qp.plan_id > :after_plan_id
     AND (ps.state = 'active' OR ps.state IS NULL)
   ORDER BY qp.plan_id ASC
   LIMIT :limit_plus_one
`;

const LIFECYCLE_STATES: ReadonlySet<string> = new Set<PlanLifecycleState>([
  "active",
  "superseded",
  "stale_goal",
  "stale_binding",
  "stale_template",
  "rejected"
]);

function integrity(reason: string): ErrorEnvelope {
  return qpFailure("E_PERSISTENCE_INTEGRITY", "qp_work_read", { reason });
}

function storageFailure(): ErrorEnvelope {
  return integrity("storage_read_failed");
}

function isLifecycleState(value: string): value is PlanLifecycleState {
  return LIFECYCLE_STATES.has(value);
}

function clampLimit(limit: number): number | null {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return null;
  }
  return Math.min(limit, MAX_ISSUES_PER_DISCOVERY);
}

export interface DefaultQpPriorPlanReaderDeps {
  readonly connection: SqliteConnection;
  readonly plans: QuestionPlanRepository;
}

/**
 * Builds the prior-plan reader over the committed `question_plan`/`plan_state`
 * rows. Only the latest `active` state (or a missing latest state row, which
 * fails closed) is enumerated; superseded/stale history is not paged.
 * Hydration and lifecycle reads go through the real plan repository, so the
 * returned refs are the persisted plan identity, never a query-only guess.
 */
export function createDefaultQpPriorPlanReader(
  deps: DefaultQpPriorPlanReaderDeps
): QpPriorPlanReadPort {
  return {
    priorPlans(q: {
      readonly binding: VersionBinding;
      readonly issue_id: string;
      readonly issue_key: string;
      readonly after?: QpWorkCursor;
      readonly limit: number;
    }): Result<QpPriorPlanPage, ErrorEnvelope> {
      const pageLimit = clampLimit(q.limit);
      if (pageLimit === null) {
        return err(qpFailure("E_SCHEMA", "qp_work_read", { field: "limit" }));
      }
      if (q.after !== undefined && q.after.issue_id !== q.issue_id) {
        return err(qpFailure("E_SCHEMA", "qp_work_read", { field: "cursor" }));
      }
      try {
        const rows = deps.connection
          .prepare<PlanRow>(PRIOR_PLAN_SQL)
          .all({
            issue_id: q.issue_id,
            issue_key: q.issue_key,
            task_id: q.binding.task_id,
            branch_id: q.binding.branch_id,
            input_epoch: q.binding.input_epoch,
            goal_version: q.binding.goal_version,
            config_version: q.binding.config_version,
            watermark: q.binding.watermark,
            after_plan_id: q.after?.plan_id ?? "",
            limit_plus_one: pageLimit + 1
          });
        const hasMore = rows.length > pageLimit;
        const pageRows = hasMore ? rows.slice(0, pageLimit) : rows;
        const items: QpPriorPlanRef[] = [];
        for (const row of pageRows) {
          if (row.state_seq === null || row.state === null) {
            return err(integrity("plan_state_missing"));
          }
          const plan = deps.plans.getPlan(row.plan_id);
          if (plan === null) {
            return err(integrity("plan_missing"));
          }
          if (plan.plan_hash !== row.plan_hash) {
            return err(integrity("plan_hash_row"));
          }
          if (plan.issue_id !== q.issue_id || plan.issue_key !== q.issue_key) {
            return err(integrity("plan_identity"));
          }
          if (
            plan.binding.task_id !== q.binding.task_id ||
            plan.binding.branch_id !== q.binding.branch_id ||
            plan.binding.input_epoch !== q.binding.input_epoch ||
            plan.binding.goal_version !== q.binding.goal_version ||
            plan.binding.config_version !== q.binding.config_version
          ) {
            return err(integrity("plan_scope"));
          }
          if (plan.binding.watermark > q.binding.watermark) {
            return err(integrity("plan_watermark"));
          }
          if (planHash(plan) !== plan.plan_hash) {
            return err(integrity("plan_canonical_hash"));
          }
          const state = deps.plans.getPlanState(row.plan_id);
          if (state === null) {
            return err(integrity("plan_state_missing"));
          }
          if (state.plan_hash !== row.plan_hash) {
            return err(integrity("plan_state_hash"));
          }
          if (state.state_seq !== row.state_seq || state.state !== row.state) {
            return err(integrity("plan_state_row"));
          }
          if (!isLifecycleState(state.state)) {
            return err(integrity("plan_state_value"));
          }
          items.push({
            plan_id: row.plan_id,
            plan_hash: row.plan_hash,
            state_seq: state.state_seq,
            state: state.state
          });
        }
        const last = items[items.length - 1];
        const next =
          hasMore && last !== undefined
            ? { issue_id: q.issue_id, plan_id: last.plan_id }
            : null;
        if (hasMore && last === undefined) {
          return err(integrity("plan_page_empty"));
        }
        return ok({ items, next });
      } catch {
        return err(storageFailure());
      }
    }
  };
}
