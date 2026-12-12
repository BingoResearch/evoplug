/**
 * Canonical acceptance-slot positions for `per_acceptance_item` plans.
 *
 * The descriptor exposes only the position and the already normalized
 * criterion/source ref. Typed acceptance fields (path/hash/command/…) are not
 * a second domain model; a Kernel verifier reads the real requirement head and
 * typed acceptance row itself.
 *
 * `requirement_ids` is the issue's requirement subset; `requirements` is the
 * same-snapshot lookup. A missing requirement keeps the planner legacy
 * fallback (`criterion = requirement_id`, no source ref); strict rejection of
 * that fallback belongs to the Kernel consumer.
 */

import { isHash, type Hash } from "../hash.js";
import { isSourceRef, type SourceRef } from "../source-ref.js";
import { compareUtf8 } from "../canonical.js";
import { sortedUnique } from "./hashes.js";
import type { RequirementView } from "./ports.js";
import { QpDomainError } from "./issue_repository.js";
import { qpFailure } from "./errors.js";

interface NormalizedAcceptanceItem {
  criterion: string;
  source_ref: SourceRef | null;
}

/** Position-only descriptor. No typed acceptance fields are mirrored. */
export interface AcceptanceSlotDescriptor {
  readonly slot: string;
  readonly requirement_id: string;
  readonly acceptance_index: number;
  readonly acceptance_count: number;
  readonly source_id: string;
  readonly criterion: string;
  readonly source_ref: SourceRef | null;
}

function acceptanceSchemaFailure(field: string): never {
  throw new QpDomainError(qpFailure("E_SCHEMA", "plan", { field }));
}

function isAcceptanceRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function acceptanceRecord(value: unknown): Record<string, unknown> {
  if (!isAcceptanceRecord(value)) {
    acceptanceSchemaFailure("acceptance");
  }
  return value;
}

function requiredAcceptanceString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    acceptanceSchemaFailure(`acceptance.${field}`);
  }
  return value;
}

function acceptanceSourceRef(value: unknown, field: string): SourceRef {
  if (typeof value !== "string") {
    acceptanceSchemaFailure(`acceptance.${field}`);
  }
  if (!isSourceRef(value)) {
    throw new QpDomainError(qpFailure("E_SOURCE_UNRETRIEVABLE", "plan"));
  }
  return value;
}

function optionalAcceptanceSourceRef(value: unknown): SourceRef | null {
  if (typeof value !== "string") {
    return null;
  }
  if (!isSourceRef(value)) {
    throw new QpDomainError(qpFailure("E_SOURCE_UNRETRIEVABLE", "plan"));
  }
  return value;
}

function optionalAcceptanceHash(record: Record<string, unknown>): Hash | undefined {
  const value = record["expected_hash"];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    acceptanceSchemaFailure("acceptance.expected_hash");
  }
  if (!isHash(value)) {
    acceptanceSchemaFailure("acceptance.expected_hash");
  }
  return value;
}

function legacyAcceptanceCriterion(record: Record<string, unknown>, requirementId: string): string {
  const text = record["text"];
  if (typeof text === "string") {
    return text;
  }
  const criterion = record["criterion"];
  return typeof criterion === "string" ? criterion : requirementId;
}

function describedAcceptance(kind: string, record: Record<string, unknown>): string {
  switch (kind) {
    case "test_pass":
      return `test_pass command=${requiredAcceptanceString(record, "command")} cwd=${requiredAcceptanceString(record, "cwd")}`;
    case "artifact_check": {
      const path = requiredAcceptanceString(record, "path");
      const expected = optionalAcceptanceHash(record);
      return expected === undefined
        ? `artifact_check path=${path}`
        : `artifact_check path=${path} expected_hash=${expected}`;
    }
    default:
      acceptanceSchemaFailure("acceptance.kind");
  }
}

function typedArrayAcceptanceItem(
  record: Record<string, unknown>,
  kind: string,
  requirementId: string
): NormalizedAcceptanceItem {
  switch (kind) {
    case "external_verification":
      return {
        criterion: requiredAcceptanceString(record, "verifier"),
        source_ref: acceptanceSourceRef(record["evidence_ref"], "evidence_ref")
      };
    case "human_acceptance":
      return {
        criterion: legacyAcceptanceCriterion(record, requirementId),
        source_ref: acceptanceSourceRef(record["source_ref"], "source_ref")
      };
    case "test_pass":
    case "artifact_check":
      return { criterion: describedAcceptance(kind, record), source_ref: null };
    default:
      if (kind === "test" || kind === "artifact" || kind === "constraint") {
        return legacyArrayAcceptanceItem(record, requirementId);
      }
      acceptanceSchemaFailure("acceptance.kind");
  }
}

function legacyArrayAcceptanceItem(record: Record<string, unknown>, requirementId: string): NormalizedAcceptanceItem {
  return {
    criterion: legacyAcceptanceCriterion(record, requirementId),
    source_ref: optionalAcceptanceSourceRef(record["source_ref"])
  };
}

function arrayAcceptanceItem(entry: unknown, requirementId: string): NormalizedAcceptanceItem {
  const record = acceptanceRecord(entry);
  const kind = record["kind"];
  if (kind === undefined) {
    return legacyArrayAcceptanceItem(record, requirementId);
  }
  if (typeof kind !== "string") {
    acceptanceSchemaFailure("acceptance.kind");
  }
  return typedArrayAcceptanceItem(record, kind, requirementId);
}

function singleAcceptanceItem(value: unknown, requirementId: string): NormalizedAcceptanceItem {
  const record = acceptanceRecord(value);
  const kind = record["kind"];
  if (
    kind === undefined ||
    kind === "human_acceptance" ||
    kind === "test" ||
    kind === "artifact" ||
    kind === "constraint"
  ) {
    const criterion = record["criterion"];
    return {
      criterion: typeof criterion === "string" ? criterion : requirementId,
      source_ref: optionalAcceptanceSourceRef(record["acceptance_ref_id"])
    };
  }
  if (typeof kind !== "string") {
    acceptanceSchemaFailure("acceptance.kind");
  }
  return typedArrayAcceptanceItem(record, kind, requirementId);
}

function acceptanceItemsOf(requirement: RequirementView): NormalizedAcceptanceItem[] {
  const acceptance: unknown = requirement.acceptance;
  if (Array.isArray(acceptance)) {
    return acceptance.map((entry) => arrayAcceptanceItem(entry, requirement.requirement_id));
  }
  return [singleAcceptanceItem(acceptance, requirement.requirement_id)];
}

export function acceptanceSourceId(
  requirementId: string,
  acceptanceIndex: number,
  acceptanceCount: number
): string {
  return acceptanceCount > 1
    ? `requirement:${requirementId}#a${String(acceptanceIndex)}`
    : `requirement:${requirementId}`;
}

interface PendingSlot {
  readonly requirement_id: string;
  readonly acceptance_index: number;
  readonly acceptance_count: number;
  readonly criterion: string;
  readonly source_ref: SourceRef | null;
}

export function acceptanceSlots(input: {
  readonly requirement_ids: readonly string[];
  readonly requirements: readonly RequirementView[];
}): AcceptanceSlotDescriptor[] {
  const requirements = new Map(
    input.requirements.map((requirement) => [requirement.requirement_id, requirement])
  );
  const items: PendingSlot[] = [];
  for (const requirementId of sortedUnique(input.requirement_ids)) {
    const requirement = requirements.get(requirementId);
    const normalized =
      requirement === undefined
        ? [{ criterion: requirementId, source_ref: null }]
        : acceptanceItemsOf(requirement);
    for (let index = 0; index < normalized.length; index += 1) {
      const item = normalized[index];
      if (item === undefined) continue;
      items.push({
        requirement_id: requirementId,
        acceptance_index: index,
        acceptance_count: normalized.length,
        criterion: item.criterion,
        source_ref: item.source_ref
      });
    }
  }
  items.sort((left, right) => {
    const byRequirement = compareUtf8(left.requirement_id, right.requirement_id);
    return byRequirement !== 0
      ? byRequirement
      : left.acceptance_index - right.acceptance_index;
  });
  return items.map((item, index) => ({
    slot: String(index).padStart(2, "0"),
    requirement_id: item.requirement_id,
    acceptance_index: item.acceptance_index,
    acceptance_count: item.acceptance_count,
    source_id: acceptanceSourceId(
      item.requirement_id,
      item.acceptance_index,
      item.acceptance_count
    ),
    criterion: item.criterion,
    source_ref: item.source_ref
  }));
}
