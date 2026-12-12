/**
 * Durable QP pending-work and issue-identity readers (Kernel-owned SQL).
 *
 * Core owns the bounded port shapes and the discovery identity rule; every
 * SELECT and every repository hydration lives here. Rows are read from the
 * five-field scope with an as-of watermark, the latest plan lifecycle, and the
 * issue's latest transition. A missing/inconsistent row fails closed.
 */

import { err, ok, type ErrorEnvelope, type Result, type VersionBinding } from "@evoplug/core";
import {
  MAX_ISSUES_PER_DISCOVERY,
  planHash,
  qpFailure,
  type Issue,
  type IssueReadRepository,
  type IssueTransitionRecord,
  type PlanLifecycleState,
  type PlanState,
  type QpIssueIdentityLookupPort,
  type QpIssueIdentityMatch,
  type QpPendingWorkCursor,
  type QpPendingWorkItem,
  type QpPendingWorkPage,
  type QpPendingWorkReadPort,
  type QuestionPlan,
  type QuestionPlanRepository
} from "@evoplug/core/evidence";
import type { SqliteConnection } from "@evoplug/storage";

const ACTIVE_ISSUE_STATES: ReadonlySet<string> = new Set([
  "proposed",
  "open",
  "needs_evidence",
  "judged",
  "abstained"
]);

const TERMINAL_ISSUE_STATES: ReadonlySet<string> = new Set([
  "closed",
  "stale_goal",
  "rejected"
]);

interface PendingRow {
  readonly [key: string]: unknown;
  readonly issue_id: string;
  readonly issue_key: string;
  readonly issue_version: number;
  readonly issue_state: string;
  readonly active_plan_count: number;
  readonly plan_id: string;
  readonly plan_hash: string;
  readonly state_seq: number | null;
  readonly plan_state: string | null;
}

interface IdentityRow {
  readonly [key: string]: unknown;
  readonly issue_id: string;
  readonly issue_key: string;
  readonly issue_version: number;
  readonly state: string;
}

const PENDING_SQL = `
  WITH page_issues AS (
    SELECT ip.issue_id AS issue_id
      FROM issue_projection ip
      JOIN question_plan qp
        ON qp.issue_id = ip.issue_id
       AND qp.issue_key = ip.issue_key
       AND qp.task_id = ip.task_id
       AND qp.branch_id = ip.branch_id
       AND qp.input_epoch = ip.input_epoch
       AND qp.goal_version = ip.goal_version
       AND qp.config_version = ip.config_version
       AND qp.watermark <= :watermark
      LEFT JOIN plan_state ps
        ON ps.plan_id = qp.plan_id
       AND ps.state_seq = (
         SELECT MAX(ps2.state_seq) FROM plan_state ps2 WHERE ps2.plan_id = qp.plan_id
       )
     WHERE ip.task_id = :task_id
       AND ip.branch_id = :branch_id
       AND ip.input_epoch = :input_epoch
       AND ip.goal_version = :goal_version
       AND ip.config_version = :config_version
       AND ip.watermark <= :watermark
       AND ip.issue_id > :after_issue_id
       AND ip.state IN ('proposed', 'open', 'needs_evidence', 'judged', 'abstained')
       AND (
         ps.state IS NULL OR
         ps.state NOT IN ('superseded', 'stale_goal', 'stale_binding', 'stale_template', 'rejected')
       )
       AND NOT EXISTS (
         SELECT 1 FROM delivery d
          WHERE d.issue_id = ip.issue_id AND d.state IN ('pending', 'submitted')
       )
       AND NOT EXISTS (
         SELECT 1 FROM evd_shard_plan sp
          WHERE sp.issue_id = ip.issue_id AND sp.state IN ('dispatched', 'completed')
       )
     GROUP BY ip.issue_id
     ORDER BY ip.issue_id ASC
     LIMIT :limit_plus_one
  )
  SELECT ip.issue_id AS issue_id,
         ip.issue_key AS issue_key,
         ip.issue_version AS issue_version,
         ip.state AS issue_state,
         (
           SELECT COUNT(*)
             FROM question_plan qp2
             JOIN plan_state ps2
               ON ps2.plan_id = qp2.plan_id
              AND ps2.state_seq = (
                SELECT MAX(ps3.state_seq) FROM plan_state ps3 WHERE ps3.plan_id = qp2.plan_id
              )
            WHERE qp2.issue_id = ip.issue_id
              AND qp2.issue_key = ip.issue_key
              AND qp2.task_id = ip.task_id
              AND qp2.branch_id = ip.branch_id
              AND qp2.input_epoch = ip.input_epoch
              AND qp2.goal_version = ip.goal_version
              AND qp2.config_version = ip.config_version
              AND qp2.watermark <= :watermark
              AND ps2.state = 'active'
         ) AS active_plan_count,
         qp.plan_id AS plan_id,
         qp.plan_hash AS plan_hash,
         ps.state_seq AS state_seq,
         ps.state AS plan_state
    FROM issue_projection ip
    JOIN page_issues pi ON pi.issue_id = ip.issue_id
    JOIN question_plan qp
      ON qp.issue_id = ip.issue_id
     AND qp.issue_key = ip.issue_key
     AND qp.task_id = ip.task_id
     AND qp.branch_id = ip.branch_id
     AND qp.input_epoch = ip.input_epoch
     AND qp.goal_version = ip.goal_version
     AND qp.config_version = ip.config_version
     AND qp.watermark <= :watermark
    LEFT JOIN plan_state ps
      ON ps.plan_id = qp.plan_id
     AND ps.state_seq = (
       SELECT MAX(ps2.state_seq) FROM plan_state ps2 WHERE ps2.plan_id = qp.plan_id
     )
   WHERE (
       ps.state IS NULL OR
       ps.state NOT IN ('superseded', 'stale_goal', 'stale_binding', 'stale_template', 'rejected')
     )
   ORDER BY ip.issue_id ASC, qp.plan_id ASC
`;

const IDENTITY_SQL = `
  SELECT issue_id, issue_key, issue_version, state
    FROM issue_projection
   WHERE task_id = :task_id
     AND branch_id = :branch_id
     AND input_epoch = :input_epoch
     AND goal_version = :goal_version
     AND config_version = :config_version
     AND watermark <= :watermark
     AND issue_key = :issue_key
   ORDER BY issue_version DESC, issue_id DESC
   LIMIT 1
`;

const DELIVERED_SQL = `
  SELECT 1 AS present
    FROM (
      SELECT 1 FROM delivery
       WHERE issue_id = :issue_id AND state IN ('pending', 'submitted')
      UNION ALL
      SELECT 1 FROM evd_shard_plan
       WHERE issue_id = :issue_id AND state IN ('dispatched', 'completed')
    )
   LIMIT 1
`;

function integrity(reason: string): ErrorEnvelope {
  return qpFailure("E_PERSISTENCE_INTEGRITY", "qp_pending_work", { reason });
}

function storageFailure(): ErrorEnvelope {
  return integrity("storage_read_failed");
}

function isLifecycleState(value: string): value is PlanLifecycleState {
  return (
    value === "active" ||
    value === "superseded" ||
    value === "stale_goal" ||
    value === "stale_binding" ||
    value === "stale_template" ||
    value === "rejected"
  );
}

function clampLimit(limit: number): number | null {
  if (!Number.isSafeInteger(limit) || limit < 1) return null;
  return Math.min(limit, MAX_ISSUES_PER_DISCOVERY);
}

function sameScope(left: VersionBinding, right: VersionBinding): boolean {
  return (
    left.task_id === right.task_id &&
    left.branch_id === right.branch_id &&
    left.input_epoch === right.input_epoch &&
    left.goal_version === right.goal_version &&
    left.config_version === right.config_version
  );
}

function sameIssueScope(issue: Issue, binding: VersionBinding): boolean {
  return sameScope(issue.binding, binding) && issue.binding.watermark <= binding.watermark;
}

function samePlanScope(plan: QuestionPlan, binding: VersionBinding): boolean {
  return sameScope(plan.binding, binding) && plan.binding.watermark <= binding.watermark;
}

function requireTransition(
  issues: IssueReadRepository,
  issue: Issue
): Result<IssueTransitionRecord, ErrorEnvelope> {
  const transition = issues.getTransition(issue.last_transition_id);
  if (transition === null) return err(integrity("issue_transition_missing"));
  if (transition.issue_id !== issue.issue_id) {
    return err(integrity("issue_transition_issue"));
  }
  if (
    transition.issue_after.issue_id !== issue.issue_id ||
    transition.issue_after.issue_version !== issue.issue_version ||
    transition.issue_after.state !== issue.state
  ) {
    return err(integrity("issue_transition_head"));
  }
  return ok(transition);
}

function hydratePlan(
  plans: QuestionPlanRepository,
  issue: Issue,
  row: PendingRow,
  binding: VersionBinding
): Result<{ plan: QuestionPlan; state: PlanState }, ErrorEnvelope> {
  const plan = plans.getPlan(row.plan_id);
  if (plan === null) return err(integrity("plan_missing"));
  if (plan.issue_id !== issue.issue_id || plan.issue_key !== issue.issue_key) {
    return err(integrity("plan_identity"));
  }
  if (!samePlanScope(plan, binding)) return err(integrity("plan_scope"));
  if (plan.plan_hash !== row.plan_hash || planHash(plan) !== plan.plan_hash) {
    return err(integrity("plan_hash"));
  }
  const state = plans.getPlanState(row.plan_id);
  if (state === null) return err(integrity("plan_state_missing"));
  if (!isLifecycleState(state.state) || state.state !== "active") {
    return err(integrity("plan_state_value"));
  }
  if (
    state.state_seq !== row.state_seq ||
    state.plan_hash !== row.plan_hash ||
    state.state !== row.plan_state
  ) {
    return err(integrity("plan_state_row"));
  }
  return ok({ plan, state });
}

export interface DefaultQpPendingWorkReaderDeps {
  readonly connection: SqliteConnection;
  readonly issues: IssueReadRepository;
  readonly plans: QuestionPlanRepository;
}

export function createDefaultQpPendingWorkReader(
  deps: DefaultQpPendingWorkReaderDeps
): QpPendingWorkReadPort {
  return {
    pendingWork(q: {
      readonly binding: VersionBinding;
      readonly after?: QpPendingWorkCursor;
      readonly limit: number;
    }): Result<QpPendingWorkPage, ErrorEnvelope> {
      const limit = clampLimit(q.limit);
      if (limit === null) return err(qpFailure("E_SCHEMA", "qp_pending_work", { field: "limit" }));
      try {
        const rows = deps.connection
          .prepare<PendingRow>(PENDING_SQL)
          .all({
            task_id: q.binding.task_id,
            branch_id: q.binding.branch_id,
            input_epoch: q.binding.input_epoch,
            goal_version: q.binding.goal_version,
            config_version: q.binding.config_version,
            watermark: q.binding.watermark,
            after_issue_id: q.after?.issue_id ?? "",
            limit_plus_one: limit + 1
          });
        const issueIds: string[] = [];
        for (const row of rows) {
          if (issueIds[issueIds.length - 1] !== row.issue_id) issueIds.push(row.issue_id);
        }
        const hasMore = issueIds.length > limit;
        const pageIssueIds = new Set(hasMore ? issueIds.slice(0, limit) : issueIds);
        const pageRows = rows.filter((row) => pageIssueIds.has(row.issue_id));
        const byIssue = new Map<string, PendingRow[]>();
        for (const row of pageRows) {
          const list = byIssue.get(row.issue_id) ?? [];
          list.push(row);
          byIssue.set(row.issue_id, list);
        }
        const items: QpPendingWorkItem[] = [];
        for (const [issueId, group] of byIssue) {
          if (group.length !== 1) return err(integrity("multiple_active_plans"));
          const row = group[0];
          if (row === undefined) return err(integrity("pending_row_missing"));
          if (row.active_plan_count > 1) {
            return err(integrity("multiple_active_plans"));
          }
          if (!ACTIVE_ISSUE_STATES.has(row.issue_state)) {
            return err(integrity("issue_state"));
          }
          const issue = deps.issues.getIssue(issueId);
          if (issue === null) return err(integrity("issue_missing"));
          if (issue.issue_key !== row.issue_key || issue.issue_version !== row.issue_version) {
            return err(integrity("issue_row"));
          }
          if (!sameIssueScope(issue, q.binding)) return err(integrity("issue_scope"));
          if (issue.state !== row.issue_state) return err(integrity("issue_state_row"));
          const transition = requireTransition(deps.issues, issue);
          if (!transition.ok) return transition;
          const hydrated = hydratePlan(deps.plans, issue, row, q.binding);
          if (!hydrated.ok) return hydrated;
          items.push({
            issue,
            plan: hydrated.value.plan,
            plan_state: hydrated.value.state,
            last_transition_id: issue.last_transition_id
          });
        }
        items.sort((left, right) =>
          left.issue.issue_id < right.issue.issue_id ? -1 : left.issue.issue_id > right.issue.issue_id ? 1 : 0
        );
        const last = items[items.length - 1];
        if (hasMore && last === undefined) return err(integrity("pending_page_empty"));
        if (q.after !== undefined && last !== undefined && last.issue.issue_id <= q.after.issue_id) {
          return err(integrity("pending_cursor"));
        }
        return ok({
          items,
          next: hasMore && last !== undefined ? { issue_id: last.issue.issue_id } : null
        });
      } catch {
        return err(storageFailure());
      }
    }
  };
}

export interface DefaultQpIssueIdentityLookupDeps {
  readonly connection: SqliteConnection;
  readonly issues: IssueReadRepository;
}

export function createDefaultQpIssueIdentityLookup(
  deps: DefaultQpIssueIdentityLookupDeps
): QpIssueIdentityLookupPort {
  return {
    findIssue(q: {
      readonly binding: VersionBinding;
      readonly issue_key: string;
    }): Result<QpIssueIdentityMatch | null, ErrorEnvelope> {
      try {
        const row = deps.connection
          .prepare<IdentityRow>(IDENTITY_SQL)
          .get({
            task_id: q.binding.task_id,
            branch_id: q.binding.branch_id,
            input_epoch: q.binding.input_epoch,
            goal_version: q.binding.goal_version,
            config_version: q.binding.config_version,
            watermark: q.binding.watermark,
            issue_key: q.issue_key
          });
        if (row === undefined) return ok(null);
        const issue = deps.issues.getIssue(row.issue_id);
        if (issue === null) return err(integrity("identity_issue_missing"));
        if (issue.issue_key !== q.issue_key || issue.issue_version !== row.issue_version) {
          return err(integrity("identity_issue_row"));
        }
        if (!sameIssueScope(issue, q.binding)) return err(integrity("identity_scope"));
        const transition = requireTransition(deps.issues, issue);
        if (!transition.ok) return transition;
        const delivered = deps.connection
          .prepare<{ present: number }>(DELIVERED_SQL)
          .get({ issue_id: issue.issue_id });
        if (delivered !== undefined) {
          return ok({ kind: "terminal", issue });
        }
        if (ACTIVE_ISSUE_STATES.has(issue.state)) {
          return ok({ kind: "active", issue });
        }
        if (TERMINAL_ISSUE_STATES.has(issue.state)) {
          return ok({ kind: "terminal", issue });
        }
        return err(integrity("identity_state"));
      } catch {
        return err(storageFailure());
      }
    }
  };
}
