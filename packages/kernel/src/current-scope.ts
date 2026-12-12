/**
 * Authoritative branch scope reader shared by the async scope port and the
 * synchronous append guard.
 *
 * The caller names only `(task_id, branch_id)`. The six-field watermark comes
 * from the branch's latest input receipt, never from a caller-supplied
 * watermark and never from the global `schema_meta.receipt_seq`.
 */

import {
  err,
  makeErrorEnvelope,
  ok,
  type ErrorEnvelope,
  type Result,
  type VersionBinding,
  type Id
} from "@evoplug/core";
import type { LedgerBranchView } from "@evoplug/ledger";
import type { SqliteConnection } from "@evoplug/storage";

export interface LatestInputRow extends Record<string, unknown> {
  readonly task_id: string;
  readonly branch_id: string;
  readonly input_epoch: number;
  readonly receipt_seq: number;
}

export interface CurrentScopeReadInput {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly task_id: Id<"task">;
  readonly branch_id: Id<"br">;
  /** Resolved config version for the branch's config space. */
  readonly config_version: string;
}

function bindingError(rule: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_VERSION_BINDING",
    category: "version",
    message_key: "error.version.binding",
    stage: "capture_scope",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path: "binding", rule }
  });
}

function scopeInternal(incident: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_INTERNAL",
    category: "internal",
    message_key: "error.internal.unexpected",
    stage: "capture_scope",
    retryable: false,
    side_effect: "none",
    details: { kind: "internal", incident_id: incident }
  });
}

/** Reads the deterministic latest input row for one branch. */
export function readLatestInputRow(
  connection: Pick<SqliteConnection, "prepare">,
  branchId: Id<"br">
): Result<LatestInputRow, ErrorEnvelope> {
  let latest: LatestInputRow | undefined;
  try {
    latest = connection
      .prepare<LatestInputRow>(
        `SELECT task_id, branch_id, input_epoch, receipt_seq
           FROM input
          WHERE branch_id = :branch_id
          ORDER BY input_epoch DESC, receipt_seq DESC
          LIMIT 1`
      )
      .get({ branch_id: branchId });
  } catch {
    return err(scopeInternal("capture_scope.input_read_failed"));
  }
  if (latest === undefined) return err(bindingError("latest_input_required"));
  return ok(latest);
}

/**
 * Builds the current binding from the branch view and its latest input row.
 * The branch view supplies goal/config; the input row supplies epoch/receipt.
 */
export function bindingFromLatestInput(
  branch: Pick<
    LedgerBranchView,
    | "task_id"
    | "branch_id"
    | "current_input_epoch"
    | "current_goal_version"
    | "current_config_version"
  >,
  latest: LatestInputRow
): Result<VersionBinding, ErrorEnvelope> {
  if (
    latest.task_id !== branch.task_id ||
    latest.branch_id !== branch.branch_id ||
    !Number.isSafeInteger(latest.input_epoch) ||
    latest.input_epoch < 1 ||
    !Number.isSafeInteger(latest.receipt_seq) ||
    latest.receipt_seq < 1
  ) {
    return err(scopeInternal("capture_scope.latest_input_invalid"));
  }
  if (latest.input_epoch !== branch.current_input_epoch) {
    return err(bindingError("input_epoch_mismatch"));
  }
  return ok({
    task_id: branch.task_id,
    branch_id: branch.branch_id,
    input_epoch: branch.current_input_epoch,
    goal_version: branch.current_goal_version,
    config_version: branch.current_config_version,
    watermark: latest.receipt_seq
  });
}

/**
 * Synchronous read used immediately before a journal append. It performs the
 * same branch/latest-input read as the async scope port, so both paths share
 * one responsibility layer and one SQL shape.
 */
export function readCurrentBindingSync(
  input: CurrentScopeReadInput
): Result<VersionBinding, ErrorEnvelope> {
  let branch: {
    readonly task_id: string;
    readonly branch_id: string;
    readonly current_goal_version: string;
  } | undefined;
  try {
    branch = input.connection
      .prepare<{
        task_id: string;
        branch_id: string;
        current_goal_version: string;
      }>(
        `SELECT task_id, branch_id, current_goal_version
           FROM branch
          WHERE task_id = :task_id AND branch_id = :branch_id`
      )
      .get({ task_id: input.task_id, branch_id: input.branch_id });
  } catch {
    return err(scopeInternal("capture_scope.branch_read_failed"));
  }
  if (branch === undefined) return err(bindingError("branch_required"));
  const latest = readLatestInputRow(input.connection, input.branch_id);
  if (!latest.ok) return latest;
  return bindingFromLatestInput(
    {
      task_id: input.task_id,
      branch_id: input.branch_id,
      current_input_epoch: latest.value.input_epoch,
      current_goal_version: branch.current_goal_version,
      current_config_version: input.config_version
    },
    latest.value
  );
}
