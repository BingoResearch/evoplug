/**
 * Artifact-capture current-scope read port.
 *
 * The capture contract requires the exact current six-field binding before it
 * observes a file. This adapter reads the authoritative branch identity
 * through `LedgerIdentityReadPort.getBranch` (which computes the branch goal,
 * highest admitted input epoch and active config version) and pairs it with
 * the same branch's latest input receipt. It never reads event-frozen goal or
 * config fields, `commit_seq`, global receipt state, or branch columns that do
 * not exist.
 */

import type { ErrorEnvelope, Result, VersionBinding } from "@evoplug/core";
import { err, makeErrorEnvelope } from "@evoplug/core";
import type { LedgerIdentityReadPort } from "@evoplug/ledger";
import type { SqliteConnection } from "@evoplug/storage";

import type { ArtifactCurrentScopeReadPort } from "./artifact-capture.js";
import { bindingFromLatestInput, readLatestInputRow } from "./current-scope.js";

export interface CaptureCurrentScopeDeps {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly identity: Pick<LedgerIdentityReadPort, "getBranch">;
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

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function cancelled(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_CANCELLED",
    category: "deadline",
    message_key: "error.cancelled",
    stage: "capture_scope",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path: "signal", rule: "aborted" }
  });
}

export function createCaptureCurrentScopeReadPort(
  deps: CaptureCurrentScopeDeps
): ArtifactCurrentScopeReadPort {
  return {
    async read(input): Promise<Result<VersionBinding, ErrorEnvelope>> {
      if (signalAborted(input.signal)) return err(cancelled());
      const branch = await deps.identity.getBranch(input.binding.branch_id);
      if (signalAborted(input.signal)) return err(cancelled());
      if (!branch.ok) return branch;
      if (branch.value === null) return err(bindingError("branch_required"));
      if (
        branch.value.task_id !== input.binding.task_id ||
        branch.value.branch_id !== input.binding.branch_id
      ) {
        return err(bindingError("task_branch_mismatch"));
      }

      const latest = readLatestInputRow(deps.connection, input.binding.branch_id);
      if (!latest.ok) return latest;
      if (latest.value.task_id !== input.binding.task_id) {
        return err(scopeInternal("capture_scope.latest_input_invalid"));
      }

      if (signalAborted(input.signal)) return err(cancelled());
      return bindingFromLatestInput(branch.value, latest.value);
    }
  };
}
