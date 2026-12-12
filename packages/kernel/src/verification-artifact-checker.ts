/**
 * Fixed artifact checker: one second complete UTF-8 read under the original
 * verification deadline and the observed-root guard.
 *
 * The capture observation remains an unbound observation. This checker reads
 * the current requirement's typed `artifact_check` criterion, verifies the
 * captured artifact version first, then the source-declared expected hash.
 * The stable receipt contains no time, random value, expected row version or
 * absolute root path.
 */

import {
  canonicalJsonText,
  hashBytes,
  isHash,
  isRecord,
  isSourceRef,
  makeErrorEnvelope,
  type ErrorEnvelope,
  type Hash,
  type JsonObject,
  type Result,
  type SourceRef
} from "@evoplug/core";
import type {
  SourceRefPort
} from "@evoplug/core";
import type {
  RootIdentityPin
} from "@evoplug/core";

import { fieldError } from "./errors.js";

import type { ArtifactBlobWritePort } from "./artifact-capture.js";
import type { RootRegistryResolver } from "./root-registry.js";
import type {
  KernelWorkspaceReadPort,
  WorkspaceObservedValue,
  WorkspaceReadResult
} from "./workspace-read-port.js";
import type { SelectedPlanQuestion } from "./verification-selector-reader.js";

export const ARTIFACT_CHECKER_SCHEMA = "rsi.fixed_artifact_checker_receipt/1" as const;
export const ARTIFACT_CHECKER_ID = "kernel.fixed_artifact_checker";
export const ARTIFACT_CHECKER_VERSION: "1" = "1";
export const ARTIFACT_CHECKER_METHOD: {
  readonly schema_version: "rsi.method_ref/1";
  readonly method_id: "artifact.check";
  readonly method_version: "1";
  readonly rule_version: "1";
} = {
  schema_version: "rsi.method_ref/1",
  method_id: "artifact.check",
  method_version: ARTIFACT_CHECKER_VERSION,
  rule_version: "1"
};

interface CaptureReceiptView {
  readonly root_id: string;
  readonly root_registration_hash: Hash;
  readonly path_rel: string;
  readonly artifact_version: Hash;
  readonly content_ref: SourceRef;
  readonly identity_kind: "dev_inode" | "file_id";
  readonly device_id: string;
  readonly file_id: string;
}

export interface CheckerObservation {
  readonly actual_hash: Hash;
  readonly expected_hash: Hash;
  readonly artifact_version: Hash;
  readonly content_ref: SourceRef;
  readonly checker_ref: SourceRef;
  readonly byte_length: number;
  readonly capture_matched: boolean;
  readonly expected_matched: boolean;
  readonly observed: WorkspaceObservedValue;
  readonly root: {
    readonly root_id: string;
    readonly root_registration_hash: Hash;
    readonly identity_pin: RootIdentityPin;
  };
  readonly source_ids: readonly string[];
  readonly source_refs: readonly SourceRef[];
  readonly method_ref: typeof ARTIFACT_CHECKER_METHOD;
}

export interface ArtifactCheckerDeps {
  readonly sources: Pick<SourceRefPort, "resolve">;
  readonly roots: Pick<RootRegistryResolver, "resolveSync">;
  readonly workspace: Pick<KernelWorkspaceReadPort, "readObserved">;
  readonly blobs: ArtifactBlobWritePort;
  readonly monotonic?: () => number;
}

function failure(path: string, rule: string, category: "schema" | "version" | "source" = "schema"): ErrorEnvelope {
  return makeErrorEnvelope({
    code:
      category === "version"
        ? "E_VERSION_BINDING"
        : category === "source"
          ? "E_SOURCE_NOT_FOUND"
          : "E_SCHEMA",
    category,
    message_key:
      category === "version"
        ? "error.version.binding"
        : category === "source"
          ? "error.source_not_found"
          : "error.schema.invalid",
    stage: "verification_artifact_checker",
    retryable: false,
    side_effect: "none",
    details:
      category === "version"
        ? { kind: "version", expected: "capture_artifact_version", actual: rule }
        : { kind: "field", path, rule }
  });
}

function reject<T>(error: ErrorEnvelope): Result<T, ErrorEnvelope> {
  return { ok: false, status: "rejected", error };
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function captureReceipt(value: unknown): CaptureReceiptView | null {
  if (!isRecord(value) || value["schema_version"] !== "rsi.artifact_capture_receipt/1") {
    return null;
  }
  const rootId = stringField(value, "root_id");
  const rootRegistrationHash = stringField(value, "root_registration_hash");
  const pathRel = stringField(value, "path_rel");
  const artifact = value["artifact"];
  const rootPin = value["root_pin"];
  if (
    rootId === null ||
    rootRegistrationHash === null ||
    !isHash(rootRegistrationHash) ||
    pathRel === null ||
    !isRecord(artifact) ||
    !isRecord(rootPin)
  ) {
    return null;
  }
  const artifactVersion = stringField(artifact, "artifact_version");
  const contentRef = stringField(artifact, "content_ref");
  const identityKind = stringField(rootPin, "identity_kind");
  const deviceId = stringField(rootPin, "device_id");
  const fileId = stringField(rootPin, "file_id");
  if (
    artifactVersion === null || !isHash(artifactVersion) ||
    contentRef === null || !isSourceRef(contentRef) ||
    (identityKind !== "dev_inode" && identityKind !== "file_id") ||
    deviceId === null || fileId === null
  ) {
    return null;
  }
  return {
    root_id: rootId,
    root_registration_hash: rootRegistrationHash,
    path_rel: pathRel,
    artifact_version: artifactVersion,
    content_ref: contentRef,
    identity_kind: identityKind,
    device_id: deviceId,
    file_id: fileId
  };
}

export function remainingDeadline(deadlineAt: number, monotonic: () => number): number | null {
  const remaining = Math.max(0, Math.ceil(deadlineAt - monotonic()));
  return remaining > 0 ? remaining : null;
}

function fullUtf8Read(observed: WorkspaceReadResult): boolean {
  return (
    observed.text !== null &&
    observed.binary === false &&
    observed.encoding === "utf8" &&
    observed.range.start === 0 &&
    observed.range.end === observed.byte_length &&
    observed.bytes.byteLength === observed.byte_length &&
    sameRef(observed.content_hash, hashBytes(observed.bytes))
  );
}

function sameRef(left: string, right: string): boolean {
  return left === right;
}

function checkerReceipt(input: {
  readonly selection: SelectedPlanQuestion;
  readonly actualHash: Hash;
  readonly expectedHash: Hash;
  readonly artifactVersion: Hash;
  readonly contentRef: SourceRef;
  readonly byteLength: number;
  readonly captureMatched: boolean;
  readonly expectedMatched: boolean;
  readonly root: CheckerObservation["root"];
}): JsonObject {
  return {
    schema_version: ARTIFACT_CHECKER_SCHEMA,
    checker_id: ARTIFACT_CHECKER_ID,
    checker_version: ARTIFACT_CHECKER_VERSION,
    plan_id: input.selection.plan.plan_id,
    plan_hash: input.selection.plan.plan_hash,
    question_key: input.selection.question.question_key,
    proposition_id: input.selection.question.proposition_id,
    fact_id: input.selection.fact.fact_id,
    requirement_id: input.selection.requirement.requirement_id,
    requirement_revision: input.selection.requirement.revision,
    criterion_slot: input.selection.slot.slot,
    source_id: input.selection.slot.source_id,
    criterion_fingerprint: input.selection.criterion_fingerprint,
    source_fingerprint: input.selection.source_fingerprint,
    path_rel: input.selection.acceptance.path,
    expected_hash: input.expectedHash,
    artifact_version: input.artifactVersion,
    content_ref: input.contentRef,
    byte_length: input.byteLength,
    root_id: input.root.root_id,
    root_registration_hash: input.root.root_registration_hash,
    root_identity_pin: {
      schema_version: input.root.identity_pin.schema_version,
      root_id: input.root.identity_pin.root_id,
      identity_kind: input.root.identity_pin.identity_kind,
      device_id: input.root.identity_pin.device_id,
      file_id: input.root.identity_pin.file_id
    },
    method_id: ARTIFACT_CHECKER_METHOD.method_id,
    method_version: ARTIFACT_CHECKER_METHOD.method_version,
    rule_version: ARTIFACT_CHECKER_METHOD.rule_version,
    capture_matched: input.captureMatched,
    expected_matched: input.expectedMatched
  };
}

export function createFixedArtifactChecker(deps: ArtifactCheckerDeps): {
  check(input: {
    readonly selection: SelectedPlanQuestion;
    readonly deadline_at_monotonic_ms: number;
    readonly signal?: AbortSignal;
  }): Promise<Result<CheckerObservation, ErrorEnvelope>>;
} {
  const monotonic = deps.monotonic ?? (() => performance.now());
  return {
    async check(input) {
      if (input.signal?.aborted === true) {
        return reject(fieldError("signal", "aborted", "E_CANCELLED"));
      }
      let remaining = remainingDeadline(input.deadline_at_monotonic_ms, monotonic);
      if (remaining === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      const producer = await deps.sources.resolve(input.selection.fact.producer_ref);
      if (!producer.ok) return reject(producer.error);
      remaining = remainingDeadline(input.deadline_at_monotonic_ms, monotonic);
      if (remaining === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      if (!producer.value.retrievable || producer.value.bytes === null) {
        return reject(failure("producer_ref", "unretrievable", "source"));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(producer.value.bytes));
      } catch {
        return reject(failure("producer_ref", "malformed_receipt"));
      }
      const receipt = captureReceipt(parsed);
      if (receipt === null) {
        return reject(failure("producer_ref", "capture_receipt_required"));
      }
      if (
        receipt.path_rel !== input.selection.acceptance.path ||
        receipt.artifact_version !== input.selection.fact.artifact_version ||
        receipt.content_ref !== input.selection.fact.source_ref
      ) {
        return reject(failure("capture", "fact_capture_mismatch", "version"));
      }

      const root = deps.roots.resolveSync({
        root_id: receipt.root_id,
        request_id: `req:artifact-checker:${input.selection.fact.fact_id}`,
        deadline_ms: remaining,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      if (!root.ok) return reject(root.error);
      if (
        root.value.root_registration_hash !== receipt.root_registration_hash ||
        root.value.root_identity_pin.identity_kind !== receipt.identity_kind ||
        root.value.root_identity_pin.device_id !== receipt.device_id ||
        root.value.root_identity_pin.file_id !== receipt.file_id
      ) {
        return reject(failure("root", "capture_root_identity_mismatch", "version"));
      }

      const observed = await deps.workspace.readObserved({
        path: input.selection.acceptance.path,
        root_id: root.value.root_id,
        max_bytes: 1_048_576,
        deadline_ms: remaining,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      if (!observed.ok) return reject(observed.error);
      remaining = remainingDeadline(input.deadline_at_monotonic_ms, monotonic);
      if (remaining === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      const value = observed.value.value;
      if (
        value.root_id !== root.value.root_id ||
        value.path_rel !== input.selection.acceptance.path ||
        !fullUtf8Read(value)
      ) {
        return reject(failure("workspace", "complete_utf8_full_file_required", "version"));
      }

      const actualHash = hashBytes(value.bytes);
      const expectedHash = input.selection.acceptance.expected_hash;
      if (typeof expectedHash !== "string" || !isHash(expectedHash)) {
        return reject(failure("acceptance.expected_hash", "declared_hash_required"));
      }
      const captureMatched = actualHash === input.selection.fact.artifact_version;
      const expectedMatched = actualHash === expectedHash;
      const receiptJson = checkerReceipt({
        selection: input.selection,
        actualHash,
        expectedHash,
        artifactVersion: receipt.artifact_version,
        contentRef: input.selection.fact.source_ref,
        byteLength: value.byte_length,
        captureMatched,
        expectedMatched,
        root: {
          root_id: root.value.root_id,
          root_registration_hash: root.value.root_registration_hash,
          identity_pin: root.value.root_identity_pin
        }
      });
      const stored = await deps.blobs.putText(canonicalJsonText(receiptJson));
      if (!stored.ok) return reject(stored.error);
      remaining = remainingDeadline(input.deadline_at_monotonic_ms, monotonic);
      if (remaining === null) {
        return reject(fieldError("deadline", "exceeded", "E_DEADLINE_EXCEEDED"));
      }
      if (stored.value.source_ref === input.selection.fact.producer_ref) {
        return reject(failure("checker_ref", "producer_verifier_distinct_required", "version"));
      }
      const sourceIds = [...new Set([
        input.selection.requirement.requirement_id,
        input.selection.fact.fact_id
      ])].sort();
      const sourceRefs = [...new Set([
        input.selection.requirement.statement_ref,
        ...input.selection.requirement.source_refs,
        stored.value.source_ref
      ])].sort();
      return {
        ok: true,
        status: "ok",
        value: {
          actual_hash: actualHash,
          expected_hash: expectedHash,
          artifact_version: receipt.artifact_version,
          content_ref: input.selection.fact.source_ref,
          checker_ref: stored.value.source_ref,
          byte_length: value.byte_length,
          capture_matched: captureMatched,
          expected_matched: expectedMatched,
          observed: observed.value,
          root: {
            root_id: root.value.root_id,
            root_registration_hash: root.value.root_registration_hash,
            identity_pin: root.value.root_identity_pin
          },
          source_ids: sourceIds,
          source_refs: sourceRefs,
          method_ref: ARTIFACT_CHECKER_METHOD
        }
      };
    }
  };
}
