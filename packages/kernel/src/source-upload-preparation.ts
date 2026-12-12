/**
 * Pre-ingest structured source preparation.
 *
 * The runtime has already normalized and mapped the host payload. This module
 * inspects the mapped `input.received` content for a declared closed
 * `rsi.requirement_source/1` document, asks the real human-attestation issuer
 * for the current event, and returns a narrow outcome. It never constructs an
 * EventDraft, edits event identity, or invents a proof.
 */

import {
  canonicalHash,
  isHash,
  makeErrorEnvelope,
  ok,
  type ErrorEnvelope,
  type EventDraft,
  type HumanAttestation,
  type Id,
  type Result
} from "@evoplug/core";
import {
  capabilityBindingKey,
  type CapabilityBinding,
  type HostEventBinding,
  type ResolvedHostPayload
} from "@evoplug/core/host";

import type {
  HumanAttestationIssue,
  IssueHumanAttestationInput
} from "./host-human-attestation.js";
import type { HostRuntimeSessionRow } from "./host-runtime.js";
import {
  inspectRequirementSourceText,
  type RequirementSourceDocument
} from "./requirement-source.js";

export type SourceUploadPreparationOutcome =
  | { readonly kind: "none" }
  | {
      readonly kind: "declared";
      readonly source: RequirementSourceDocument;
      readonly directive: "explicit";
      readonly human_attestation: HumanAttestation | null;
    };

export interface SourceUploadPreparationInput {
  readonly draft: EventDraft;
  readonly resolved: ResolvedHostPayload;
  readonly session: HostRuntimeSessionRow;
  readonly received_at: number;
  readonly remaining_ms: () => number;
  readonly signal: AbortSignal;
}

export interface SourceUploadPreparationDeps {
  readonly issue: (
    input: Omit<IssueHumanAttestationInput, "confirm">
  ) => Promise<Result<HumanAttestationIssue, ErrorEnvelope>>;
  readonly resolve_capability: (input: {
    readonly session: HostRuntimeSessionRow;
  }) => Promise<
    Result<
      { readonly binding: CapabilityBinding; readonly capability_id: Id<"cap"> } | null,
      ErrorEnvelope
    >
  >;
  readonly now: () => number;
}

export type SourceUploadPreparation = (
  input: SourceUploadPreparationInput
) => Promise<Result<SourceUploadPreparationOutcome, ErrorEnvelope>>;

function deadlineError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_DEADLINE_EXCEEDED",
    category: "deadline",
    message_key: "error.deadline.exceeded",
    stage: "source_upload_preparation",
    retryable: true,
    details: { kind: "none" }
  });
}

function sourceError(path: string, rule: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_SCHEMA",
    category: "schema",
    message_key: "error.schema",
    stage: "source_upload_preparation",
    details: { kind: "field", path, rule }
  });
}

function hostBindingFor(
  draft: EventDraft,
  session: HostRuntimeSessionRow,
  receivedAt: number
): Result<HostEventBinding, ErrorEnvelope> {
  // The proof binds the event's normalized native session, not the runtime
  // session field: an ephemeral runtime session stores its ready-time instance
  // key there, which is an opaque alias and not the event's native session.
  const nativeSession = draft.native_session_id;
  if (nativeSession.length === 0) {
    return { ok: false, status: "rejected", error: sourceError("draft.native_session_id", "required") };
  }
  const eventKey = draft.event_identity_key;
  if (!isHash(eventKey)) {
    return { ok: false, status: "rejected", error: sourceError("draft.event_identity_key", "hash") };
  }
  return ok({
    host_id: session.host_id,
    host_version: session.host_version,
    adapter_id: session.adapter_id,
    adapter_version: session.adapter_version,
    implementation_hash: session.implementation_hash,
    mode: session.mode,
    config_space: session.config_space,
    host_event: draft.host_event,
    native_session_id: nativeSession,
    ...(draft.native_message_id === undefined ? {} : { native_message_id: draft.native_message_id }),
    ...(draft.native_event_id === undefined ? {} : { native_event_id: draft.native_event_id }),
    ...(draft.source_seq === undefined ? {} : { source_seq: draft.source_seq }),
    stream_id: canonicalHash({
      host_id: session.host_id,
      config_space: session.config_space,
      mode: session.mode,
      native_session_id: nativeSession
    }),
    receipt_seq: Math.max(1, draft.source_seq ?? 1),
    event_identity_key: eventKey,
    occurred_at: draft.occurred_at,
    received_at: receivedAt
  });
}

/**
 * The declared source may reserve the host-native confirmation slot only when
 * every trust-bearing coordinate says the authenticated host runtime carried a
 * real typed user input. The session row is kernel-authenticated; the origin
 * and attribution come from the normalized event, not from the caller.
 */
function mayAttestSource(
  draft: EventDraft,
  session: HostRuntimeSessionRow
): boolean {
  return (
    session.session_role === "host_session" &&
    session.mode === "interactive" &&
    (draft.origin === "user" || draft.origin === "unknown") &&
    draft.attribution.typed_user_message
  );
}

export function createSourceUploadPreparation(
  deps: SourceUploadPreparationDeps
): SourceUploadPreparation {
  return async (input) => {
    const payload = input.draft.payload;
    if (payload.kind !== "input.received") {
      return ok({ kind: "none" });
    }
    if (payload.content.encoding !== "utf8") {
      return ok({ kind: "none" });
    }
    const inspected = inspectRequirementSourceText(payload.content.data);
    if (inspected.status === "none") {
      return ok({ kind: "none" });
    }
    if (inspected.status === "rejected") {
      return { ok: false, status: "rejected", error: inspected.error };
    }
    if (input.signal.aborted) {
      return {
        ok: false,
        status: "rejected",
        error: {
          ...sourceError("signal", "cancelled"),
          code: "E_CANCELLED",
          category: "deadline"
        }
      };
    }
    if (input.remaining_ms() < 1) {
      return { ok: false, status: "rejected", error: deadlineError() };
    }
    // Appendix H.3/L.1: only an interactive host session whose event is an
    // actually typed user message may reserve the host-native confirmation
    // slot. A kernel probe (`session_role=evaluator`), a non-interactive mode,
    // or a non-typed origin keeps the weaker origin and directive and is never
    // asked for native confirmation.
    if (!mayAttestSource(input.draft, input.session)) {
      return ok({
        kind: "declared",
        source: inspected.value,
        directive: inspected.directive_strength,
        human_attestation: null
      });
    }
    const capability = await deps.resolve_capability({ session: input.session });
    if (!capability.ok) {
      return capability;
    }
    if (input.signal.aborted) {
      return {
        ok: false,
        status: "rejected",
        error: {
          ...sourceError("signal", "cancelled"),
          code: "E_CANCELLED",
          category: "deadline"
        }
      };
    }
    const remaining = input.remaining_ms();
    if (remaining < 1) {
      return { ok: false, status: "rejected", error: deadlineError() };
    }
    if (capability.value === null) {
      return ok({ kind: "declared", source: inspected.value, directive: inspected.directive_strength, human_attestation: null });
    }
    const hostBinding = hostBindingFor(input.draft, input.session, input.received_at);
    if (!hostBinding.ok) {
      return hostBinding;
    }
    const eventKey = hostBinding.value.event_identity_key;
    const bindingKey = capabilityBindingKey(capability.value.binding);
    const issued = await deps.issue({
      request_id: `source:${String(eventKey)}`,
      runtime_session_id: input.session.session_id,
      binding: capability.value.binding,
      host_binding: hostBinding.value,
      event_identity_key: eventKey,
      native_session_id: input.draft.native_session_id,
      deadline_ms: remaining,
      capability_id: capability.value.capability_id
    });
    if (!issued.ok) {
      return issued;
    }
    if (
      issued.value.event_identity_key !== eventKey ||
      issued.value.binding_key === null ||
      issued.value.binding_key !== bindingKey
    ) {
      return {
        ok: false,
        status: "rejected",
        error: sourceError("issue.binding", "mismatch")
      };
    }
    const verified = issued.value.status === "verified";
    if (verified && (issued.value.evidence_ref === null || issued.value.confirmed_at === null)) {
      return {
        ok: false,
        status: "rejected",
        error: sourceError("issue.evidence_ref", "required_for_verified")
      };
    }
    let human_attestation: HumanAttestation | null = null;
    if (verified) {
      const evidenceRef = issued.value.evidence_ref;
      const confirmedAt = issued.value.confirmed_at;
      if (evidenceRef === null || confirmedAt === null) {
        return {
          ok: false,
          status: "rejected",
          error: sourceError("issue.evidence_ref", "required_for_verified")
        };
      }
      human_attestation = {
        kind: "host_verified_interactive_user",
        capability_id: capability.value.capability_id,
        evidence_ref: evidenceRef,
        confirmed_at: confirmedAt
      };
    }
    return ok({
      kind: "declared",
      source: inspected.value,
      directive: inspected.directive_strength,
      human_attestation
    });
  };
}
