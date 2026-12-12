/**
 * Pure event builders shared by the generic and fact-verification StateRow
 * writers.
 *
 * These helpers own the canonical event key and after-image hash preimages.
 * Callers must not copy the formulas: the generic batch path and the special
 * three-member fact-verification frame both build the same `state_row.recorded`
 * event from these functions.
 */

import { canonicalHash, type Hash, type Id, type JsonValue, type VersionBinding } from "@evoplug/core";

/** The binding as a canonical JSON value; `null` for a global batch. */
export function bindingAsJson(binding: VersionBinding | null): JsonValue {
  if (binding === null) {
    return null;
  }
  return {
    task_id: binding.task_id,
    branch_id: binding.branch_id,
    input_epoch: binding.input_epoch,
    goal_version: binding.goal_version,
    config_version: binding.config_version,
    watermark: binding.watermark
  };
}

/** `after_hash = sha256(JCS({row_schema,row_json}))` (DD-FND-059.1.2). */
export function stateRowAfterHash(rowSchema: string, rowJson: string): Hash {
  return canonicalHash({ row_schema: rowSchema, row_json: rowJson });
}

export interface BuildRowEventInput {
  readonly row_schema: string;
  readonly operation: "insert" | "update" | "transition";
  readonly row_json: string;
  readonly object_key: string;
  readonly binding: VersionBinding | null;
  readonly document_id: Hash | null;
  readonly before_hash: Hash | null;
  readonly after_hash: Hash;
  readonly event_id: Id<"ev">;
  readonly recorded_at: number;
}

/** The `state_row.recorded` event of one typed row. */
export function buildRowEvent(input: BuildRowEventInput): Record<string, JsonValue> {
  const eventKey = canonicalHash({
    event_type: "state_row.recorded",
    entity_type: "state_row",
    entity_id: input.object_key,
    operation: input.operation,
    before_hash: input.before_hash,
    after_hash: input.after_hash,
    binding: bindingAsJson(input.binding),
    document_id: input.document_id
  });
  return {
    schema_version: "rsi.ledger_event/1",
    event_id: input.event_id,
    event_key: eventKey,
    event_type: "state_row.recorded",
    entity_type: "state_row",
    entity_id: input.object_key,
    operation: input.operation,
    binding: bindingAsJson(input.binding),
    before_hash: input.before_hash,
    after_hash: input.after_hash,
    row_schema: input.row_schema,
    row_json: input.row_json,
    document_id: input.document_id,
    payload_hash: input.after_hash,
    recorded_at: input.recorded_at
  };
}
