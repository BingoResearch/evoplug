/**
 * TaskOutcome producer (design §6.2, G5).
 *
 * A committed `host.boundary` event is the only trigger. When the host reports
 * no pending work and the boundary is a stop/agent_end/session_end, the ledger
 * evaluates the task outcome: `succeeded` only when independent success
 * evidence covers every active requirement, `ended_unverified` otherwise. A
 * boundary that still claims pending work leaves the outcome `active`, so a
 * review never starts from a half-finished turn.
 */

import type { ErrorEnvelope, Id, Result, VersionBinding } from "@evoplug/core";
import { OutcomeService, type LedgerPorts } from "@evoplug/ledger";
import type { SqlRow, SqliteConnection } from "@evoplug/storage";

import type { CommittedHostEvent } from "./online-pipeline.js";
import { isKernelProbeNativeSession } from "./probe-session.js";

export interface OutcomeIntakeDeps {
  readonly connection: SqliteConnection;
  readonly ledger: LedgerPorts;
  readonly now: () => number;
  readonly on_error?: (error: ErrorEnvelope) => void;
  readonly on_evaluated?: (info: {
    readonly event_type: string;
    readonly boundary: boolean;
    readonly pending_tool: boolean;
  }) => void;
}

export interface OutcomeIntake {
  onCommitted(event: CommittedHostEvent): Promise<void>;
  /**
   * Evaluates the outcome at an explicit binding. Session-end flush uses this
   * after a resume advanced the input epoch without a new host boundary, so a
   * stale outcome revision cannot block the review.
   */
  evaluateAt(
    binding: VersionBinding,
    boundary_event_id: Id<"ev">
  ): Promise<Result<unknown, ErrorEnvelope>>;
  drain(): Promise<void>;
}

const BOUNDARIES = new Set(["stop", "agent_end", "session_end"]);
const BOUNDARY_NATIVE_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "session_stop",
  "session_shutdown",
  "stop",
  "session_end",
  // Claude Code and Codex spell the same host events in camel case.
  "Stop",
  "SessionEnd",
  // OpenCode interactive mode has no execution report; the adapter proves the
  // previous turn ended when the next prompt arrives.
  "session.turn.completed"
]);

/**
 * True when a committed payload is an outcome boundary. A boundary whose
 * async/queue facts are unknown is committed as `host.unclassified` by the
 * payload mapper; the native hook still names a real boundary, and the runtime
 * stream itself proves whether a tool result is outstanding, so those events
 * are evaluated too instead of being dropped forever.
 */
export function isOutcomeBoundary(payload: unknown, hostEvent?: string): boolean {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  if (record["kind"] === "host.boundary") {
    return (
      typeof record["boundary"] === "string" &&
      BOUNDARIES.has(record["boundary"]) &&
      record["pending_work_claimed"] !== true
    );
  }
  return (
    record["kind"] === "host.unclassified" &&
    typeof hostEvent === "string" &&
    BOUNDARY_NATIVE_TYPES.has(hostEvent)
  );
}

/**
 * Runtime-stream pending proof (closure design appendix C.1, DD-TRG-006).
 *
 * The host hook is not the source of truth for pending work: Claude Code's
 * `Stop` carries no retry/async/queue-empty field at all. The committed
 * `tool.call`/`tool.result` stream is the only authoritative proof. Pair by
 * `tool_call_id`; only an exact one-call/one-result pairing proves `none`.
 *
 * A repeated `tool_call_id` within one session is not deduplicated: two calls
 * or two results with the same id are different event identities and make the
 * pairing ambiguous. The pairing is scoped to one session and one input epoch
 * because a host `tool_call_id` is only unique inside its native session, and
 * an unpaired call belongs to the input generation that produced it (the fact
 * producer reads call evidence by session too). Pairing across sessions would
 * treat a reused id as a duplicate or orphan; counting a crashed session's
 * abandoned call for a later input would make every later boundary of the
 * branch unprovable forever. Events with a missing epoch stay in scope, so
 * unreadable collection stays fail-closed instead of silently proving `none`.
 *
 * A boundary read also passes its watermark so later commits cannot rewrite an
 * earlier boundary; the outcome path omits the watermark and keeps
 * current-task semantics.
 */
export type RuntimePendingProof = "none" | "pending" | "unknown";

export interface RuntimePendingScope {
  /** Pair only inside this FND session; omitted reads the whole branch. */
  readonly session_id?: string;
  /** Pair only inside this input epoch; omitted reads every epoch. */
  readonly input_epoch?: number;
  /** Ignore events committed after this branch watermark. */
  readonly watermark?: number;
}

export function runtimePendingProof(
  connection: SqliteConnection,
  branchId: string,
  scope: RuntimePendingScope = {}
): RuntimePendingProof {
  const sessionId = scope.session_id ?? null;
  const inputEpoch = scope.input_epoch ?? null;
  const watermark = scope.watermark ?? null;
  try {
    const row = connection
      .prepare<SqlRow>(
        `WITH calls AS (
           SELECT json_extract(payload_text, '$.tool_call_id') AS id,
                  COUNT(*) AS row_count,
                  COUNT(DISTINCT event_key) AS identity_count
             FROM event_log
            WHERE branch_id = :branch_id AND event_type = 'tool.call'
              AND (:session_id IS NULL OR session_id = :session_id)
              AND (:input_epoch IS NULL OR input_epoch IS NULL OR input_epoch = :input_epoch)
              AND (:watermark IS NULL OR watermark <= :watermark)
            GROUP BY id
         ), results AS (
           SELECT json_extract(payload_text, '$.tool_call_id') AS id,
                  COUNT(*) AS row_count,
                  COUNT(DISTINCT event_key) AS identity_count
             FROM event_log
            WHERE branch_id = :branch_id AND event_type = 'tool.result'
              AND (:session_id IS NULL OR session_id = :session_id)
              AND (:input_epoch IS NULL OR input_epoch IS NULL OR input_epoch = :input_epoch)
              AND (:watermark IS NULL OR watermark <= :watermark)
            GROUP BY id
         )
         SELECT
           (SELECT COUNT(*) FROM calls WHERE id IS NULL) AS calls_without_id,
           (SELECT COUNT(*) FROM results WHERE id IS NULL) AS results_without_id,
           (SELECT COUNT(*) FROM calls WHERE id IS NOT NULL
              AND (row_count > 1 OR identity_count > 1)) AS duplicate_calls,
           (SELECT COUNT(*) FROM results WHERE id IS NOT NULL
              AND (row_count > 1 OR identity_count > 1)) AS duplicate_results,
           (SELECT COUNT(*) FROM calls c LEFT JOIN results r ON r.id = c.id
              WHERE c.id IS NOT NULL AND r.id IS NULL) AS outstanding,
           (SELECT COUNT(*) FROM results r LEFT JOIN calls c ON c.id = r.id
              WHERE r.id IS NOT NULL AND c.id IS NULL) AS orphan_results`
      )
      .get({ branch_id: branchId, session_id: sessionId, input_epoch: inputEpoch, watermark });
    const callsWithoutId = Number(row?.["calls_without_id"] ?? 0);
    const resultsWithoutId = Number(row?.["results_without_id"] ?? 0);
    const duplicateCalls = Number(row?.["duplicate_calls"] ?? 0);
    const duplicateResults = Number(row?.["duplicate_results"] ?? 0);
    const orphanResults = Number(row?.["orphan_results"] ?? 0);
    if (
      callsWithoutId > 0 ||
      resultsWithoutId > 0 ||
      duplicateCalls > 0 ||
      duplicateResults > 0 ||
      orphanResults > 0
    ) {
      return "unknown";
    }
    return Number(row?.["outstanding"] ?? 0) > 0 ? "pending" : "none";
  } catch {
    return "unknown";
  }
}

/**
 * A committed tool call without its result keeps the task `active`. An
 * unproven stream is treated the same way: no outcome is written from an
 * unknown pending state. Outcome evaluation is current-task state, so the
 * pairing follows the boundary's session and input epoch: an abandoned call
 * from an earlier generation is that generation's collection defect and must
 * not freeze the current one forever.
 */
function hasPendingTool(
  connection: SqliteConnection,
  branchId: string,
  sessionId: string,
  inputEpoch: number
): boolean {
  return (
    runtimePendingProof(connection, branchId, {
      session_id: sessionId,
      input_epoch: inputEpoch
    }) !== "none"
  );
}

export function createOutcomeIntake(deps: OutcomeIntakeDeps): OutcomeIntake {
  const service = new OutcomeService(deps.ledger);
  const pending = new Set<Promise<void>>();

  async function evaluate(event: CommittedHostEvent): Promise<Result<unknown, ErrorEnvelope> | null> {
    // Appendix H.3: a kernel probe session never creates a TaskOutcome.
    if (isKernelProbeNativeSession(deps.connection, event.draft.native_session_id)) {
      return null;
    }
    const boundary = isOutcomeBoundary(event.draft.payload, event.draft.host_event);
    const binding: VersionBinding = event.binding;
    const pendingTool = hasPendingTool(
      deps.connection,
      binding.branch_id,
      event.receipt.session_id,
      binding.input_epoch
    );
    try {
      deps.on_evaluated?.({
        event_type: event.draft.payload.kind,
        boundary,
        pending_tool: pendingTool
      });
    } catch {
      // Diagnostic only.
    }
    if (!boundary) return null;
    if (pendingTool) return null;
    return await service.evaluateTaskOutcome({
      binding,
      boundary_event_id: event.receipt.event_id as Id<"ev">,
      explicit_lifecycle_event: null,
      pending_work: [],
      external_blockers: []
    });
  }

  function onCommitted(event: CommittedHostEvent): Promise<void> {
    const work = evaluate(event)
      .then((result) => {
        if (result !== null && !result.ok) deps.on_error?.(result.error);
      })
      .catch(() => undefined)
      .finally(() => {
        pending.delete(work);
      });
    pending.add(work);
    return work;
  }

  async function evaluateAt(
    binding: VersionBinding,
    boundary_event_id: Id<"ev">
  ): Promise<Result<unknown, ErrorEnvelope>> {
    return await service.evaluateTaskOutcome({
      binding,
      boundary_event_id,
      explicit_lifecycle_event: null,
      pending_work: [],
      external_blockers: []
    });
  }

  async function drain(): Promise<void> {
    while (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
  }

  return { onCommitted, evaluateAt, drain };
}
