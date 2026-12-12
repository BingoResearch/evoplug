/**
 * Artifact-capture root adapter.
 *
 * A capture never guesses a directory. The root is authorized only by the
 * explicit HOST activation map, the live pin already loaded by the root
 * registry, the persisted `root_registration` identity, and the upload/session
 * chain that committed the source event. Absolute paths stay call-stack
 * values: they are returned in the capture context but never enter an error
 * envelope, row, hash or receipt.
 *
 * The upload, runtime session, core session and adapter registration are one
 * domain; `root_registration` and the registry pin are a separate managed-root
 * domain. Their hashes are checked against each other only inside their own
 * domain, never compared as if a runtime registration hash were a root
 * registration hash.
 */

import { join } from "node:path";
import { performance } from "node:perf_hooks";

import type { ErrorEnvelope, Hash, Id, Result, RootResolver } from "@evoplug/core";
import {
  err,
  isHash,
  newId,
  isHostId,
  isHostMode,
  isId,
  makeErrorEnvelope,
  ok
} from "@evoplug/core";
import { parseScopeFromJson } from "@evoplug/ledger";
import type { SqliteConnection } from "@evoplug/storage";

import type {
  ArtifactCaptureRootContext,
  ArtifactCaptureRootReadPort
} from "./artifact-capture.js";
import type { RootRegistry, RootRegistryEntry } from "./root-registry.js";
import type {
  HostSourceContextIdentity,
  HostSourceContextSelection
} from "./host-source-context.js";
import { createWorkspaceRootsFromRegistry } from "./workspace-read-port.js";

interface BlobRow extends Record<string, unknown> {
  readonly byte_length: number;
  readonly state: string;
}

interface UploadRow extends Record<string, unknown> {
  readonly receipt_ref: string;
  readonly session_id: string | null;
  readonly registration_hash: string;
  readonly payload_hash: string;
  readonly created_at: number;
}

interface RuntimeSessionRow extends Record<string, unknown> {
  readonly session_id: string;
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
  readonly adapter_id: string;
  readonly adapter_version: string;
  readonly implementation_hash: string;
  readonly registration_hash: string;
  readonly native_session_id: string | null;
  readonly state: string;
  readonly session_role: string;
  readonly started_at: number;
  readonly working_directory: string | null;
}

interface RegistrationRow extends Record<string, unknown> {
  readonly registration_hash: string;
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
  readonly adapter_id: string;
  readonly adapter_version: string;
  readonly implementation_hash: string;
  readonly state: string;
}

interface EventRow extends Record<string, unknown> {
  readonly event_id: string;
  readonly event_key: string;
  readonly task_id: string;
  readonly branch_id: string;
  readonly session_id: string;
  readonly host_id: string;
  readonly config_space: string;
  readonly content_hash: string | null;
}

interface CoreSessionRow extends Record<string, unknown> {
  readonly session_id: string;
  readonly host_id: string;
  readonly config_space: string;
  readonly external_session_id: string | null;
}

interface RootRow extends Record<string, unknown> {
  readonly root_id: string;
  readonly registration_hash: string;
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
  readonly adapter_id: string;
  readonly native_root_ref: string;
  readonly identity_kind: string;
  readonly device_id: string;
  readonly file_id: string;
  readonly registered_at: number;
  readonly row_version: number;
  readonly project_id: string | null;
}

interface TaskRow extends Record<string, unknown> {
  readonly project_id: string | null;
}

export interface CaptureRootReadDeps {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly registry: Pick<RootRegistry, "lookup"> | null;
  /** Existing RootRegistry live resolver; reuse its path/pin inspection. */
  readonly resolver: Pick<RootResolver, "resolve">;
  /**
   * Optional cross-check for direct callers that still own an explicit map.
   * The authoritative per-call snapshot is `input.approved_roots`; registry
   * lookup below authorizes the actual path. Kernel composition omits this.
   */
  readonly approved_roots?: ReadonlyMap<string, string>;
  /** Kernel-private committed-frame selector for the historical snapshot. */
  readonly contexts: (input: {
    readonly event_id: Id<"ev">;
    readonly event_key: Hash;
    readonly raw_hash: Hash;
    readonly content_hash: Hash | null;
    readonly identity: HostSourceContextIdentity;
    readonly signal?: AbortSignal;
    readonly deadline_ms?: number;
  }) => Promise<HostSourceContextSelection>;
}

type CaptureRootFailure =
  | "E_SOURCE_NOT_FOUND"
  | "E_ROOT_NOT_FOUND"
  | "E_ROOT_UNAVAILABLE"
  | "E_ROOT_AMBIGUOUS"
  | "E_CONFLICT"
  | "E_VERSION_BINDING"
  | "E_SCHEMA";

const FAILURE_CATEGORY: Readonly<Record<CaptureRootFailure, ErrorEnvelope["category"]>> = {
  E_SOURCE_NOT_FOUND: "source",
  E_ROOT_NOT_FOUND: "not_found",
  E_ROOT_UNAVAILABLE: "source",
  E_ROOT_AMBIGUOUS: "conflict",
  E_CONFLICT: "conflict",
  E_VERSION_BINDING: "version",
  E_SCHEMA: "schema"
};

function failure(code: CaptureRootFailure, path: string, rule: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code,
    category: FAILURE_CATEGORY[code],
    message_key: `error.${code.toLowerCase()}`,
    stage: "capture_root",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path, rule }
  });
}

function cancelFailure(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_CANCELLED",
    category: "deadline",
    message_key: "error.cancelled",
    stage: "capture_root",
    retryable: false,
    side_effect: "none",
    details: { kind: "none" }
  });
}

function deadlineFailure(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_DEADLINE_EXCEEDED",
    category: "deadline",
    message_key: "error.deadline.exceeded",
    stage: "capture_root",
    retryable: false,
    side_effect: "none",
    details: { kind: "none" }
  });
}

function internalFailure(incident: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_INTERNAL",
    category: "internal",
    message_key: "error.internal.unexpected",
    stage: "capture_root",
    retryable: false,
    side_effect: "none",
    details: { kind: "internal", incident_id: incident }
  });
}


function asNullableString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(row: Record<string, unknown>, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function sameApprovedMap(
  configured: ReadonlyMap<string, string>,
  supplied: ReadonlyMap<string, string>
): boolean {
  if (configured.size !== supplied.size) return false;
  for (const [rootId, path] of configured) {
    if (supplied.get(rootId) !== path) return false;
  }
  return true;
}

function sameRootRow(entry: RootRegistryEntry, row: RootRow): boolean {
  return (
    row.root_id === entry.root_id &&
    row.registration_hash === entry.registration_hash &&
    row.host_id === entry.host_id &&
    row.mode === entry.mode &&
    row.config_space === entry.config_space &&
    row.adapter_id === entry.adapter_id &&
    row.native_root_ref === entry.native_root_ref &&
    row.identity_kind === entry.identity_kind &&
    row.device_id === entry.device_id &&
    row.file_id === entry.file_id &&
    row.registered_at === entry.registered_at &&
    row.row_version === entry.row_version
  );
}

/**
 * Reader for the roots the capture/context path may use.
 *
 * Explicit injected roots are a strict override, including an empty map (an
 * explicit denial). Without injection, reuse the same live-approved roots the
 * workspace read path already trusts: `lookup` revalidates canonical path,
 * identity pin and revoked managed state on every call, and no path is derived
 * here. Each call returns a fresh immutable snapshot.
 */
export function createCaptureApprovedRootsReader(deps: {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly registry: Pick<RootRegistry, "lookup">;
  readonly explicit?: ReadonlyMap<string, string>;
}): () => ReadonlyMap<string, string> {
  if (deps.explicit !== undefined) {
    return () => new Map(deps.explicit);
  }
  return () =>
    new Map(
      createWorkspaceRootsFromRegistry({
        connection: deps.connection,
        registry: deps.registry
      })().map((root) => [root.root_id, root.path] as const)
    );
}

export function createCaptureRootReadPort(
  deps: CaptureRootReadDeps
): ArtifactCaptureRootReadPort {
  return {
    async resolve(input): Promise<Result<ArtifactCaptureRootContext, ErrorEnvelope>> {
      const deadlineMs = Math.min(input.deadline_ms ?? 2_000, 2_000);
      const deadlineAt = performance.now() + deadlineMs;
      const remaining = (): number => Math.max(0, Math.ceil(deadlineAt - performance.now()));
      const stop = (): ErrorEnvelope | null => {
        if (input.signal?.aborted === true) return cancelFailure();
        if (remaining() <= 0) return deadlineFailure();
        return null;
      };
      const entryStop = stop();
      if (entryStop !== null) return err(entryStop);
      // One immutable snapshot for this resolve call. The map is a configured
      // filter; the registry lookup and live resolver below still authorize
      // the concrete path, pin and scope.
      const approvedRoots = input.approved_roots;
      if (
        deps.approved_roots !== undefined &&
        !sameApprovedMap(deps.approved_roots, approvedRoots)
      ) {
        return err(failure("E_ROOT_UNAVAILABLE", "approved_roots", "explicit_map_required"));
      }
      if (deps.registry === null) {
        return err(failure("E_ROOT_UNAVAILABLE", "approved_roots", "registry_required"));
      }
      if (!isId(input.event_id, "ev")) {
        return err(failure("E_SOURCE_NOT_FOUND", "event_id", "event_required"));
      }

      let uploads: UploadRow[];
      try {
        uploads = deps.connection
          .prepare<UploadRow>(
            `SELECT receipt_ref, session_id, registration_hash, payload_hash, created_at
               FROM host_runtime_upload
              WHERE receipt_ref = :event_id`
          )
          .all({ event_id: input.event_id });
      } catch {
        return err(internalFailure("capture_root.upload_read_failed"));
      }
      if (uploads.length === 0) {
        return err(failure("E_ROOT_UNAVAILABLE", "upload", "authenticated_upload_required"));
      }
      // Every receipt context must be complete. A malformed or ambiguous row
      // is not silently filtered away while another row could look unique.
      for (const row of uploads) {
        if (
          typeof row.session_id !== "string" ||
          row.session_id.length === 0 ||
          !isHash(row.registration_hash) ||
          !isHash(row.payload_hash) ||
          asNumber(row, "created_at") === null
        ) {
          return err(failure("E_ROOT_UNAVAILABLE", "upload", "complete_upload_context_required"));
        }
        let payload: BlobRow | undefined;
        try {
          payload = deps.connection
            .prepare<BlobRow>(
              "SELECT byte_length, state FROM blob WHERE blob_hash = :blob_hash"
            )
            .get({ blob_hash: row.payload_hash });
        } catch {
          return err(internalFailure("capture_root.payload_blob_read_failed"));
        }
        if (payload === undefined || payload.state !== "present") {
          return err(failure("E_ROOT_UNAVAILABLE", "payload_blob", "present_required"));
        }
      }
      const signatures = new Set(
        uploads.map((row) => `${row.registration_hash}|${row.session_id}|${row.payload_hash}`)
      );
      if (signatures.size > 1) {
        return err(failure("E_CONFLICT", "upload", "conflicting_receipt_contexts"));
      }
      const upload = uploads[0];
      if (upload === undefined) {
        return err(failure("E_ROOT_UNAVAILABLE", "upload", "authenticated_upload_required"));
      }
      const uploadSessionId = upload.session_id;
      if (uploadSessionId === null || !isId(uploadSessionId, "rts")) {
        return err(failure("E_ROOT_UNAVAILABLE", "upload", "runtime_session_required"));
      }

      let runtime: RuntimeSessionRow | undefined;
      try {
        runtime = deps.connection
          .prepare<RuntimeSessionRow>(
            `SELECT session_id, host_id, mode, config_space, adapter_id, adapter_version,
                    implementation_hash, registration_hash, native_session_id, state,
                    session_role, started_at, working_directory
               FROM host_runtime_session
              WHERE session_id = :session_id`
          )
          .get({ session_id: uploadSessionId });
      } catch {
        return err(internalFailure("capture_root.session_read_failed"));
      }
      if (runtime === undefined) {
        return err(failure("E_ROOT_UNAVAILABLE", "session", "runtime_session_required"));
      }
      if (runtime.registration_hash !== upload.registration_hash) {
        return err(failure("E_CONFLICT", "registration_hash", "upload_session_mismatch"));
      }
      if (runtime.session_role !== "host_session") {
        return err(failure("E_ROOT_UNAVAILABLE", "session_role", "host_session_required"));
      }
      if (runtime.state !== "ready" && runtime.state !== "closed") {
        return err(failure("E_ROOT_UNAVAILABLE", "session_state", "ready_or_closed_required"));
      }
      const hostId = runtime.host_id;
      const hostMode = runtime.mode;
      if (!isHostId(hostId) || !isHostMode(hostMode)) {
        return err(internalFailure("capture_root.session_identity_invalid"));
      }
      if (!isId(runtime.adapter_id, "adp")) {
        return err(internalFailure("capture_root.session_adapter_invalid"));
      }
      if (runtime.session_id !== uploadSessionId) {
        return err(internalFailure("capture_root.session_identity_invalid"));
      }

      let registration: RegistrationRow | undefined;
      try {
        registration = deps.connection
          .prepare<RegistrationRow>(
            `SELECT registration_hash, host_id, mode, config_space, adapter_id,
                    adapter_version, implementation_hash, state
               FROM adapter_registration
              WHERE registration_hash = :registration_hash`
          )
          .get({ registration_hash: runtime.registration_hash });
      } catch {
        return err(internalFailure("capture_root.registration_read_failed"));
      }
      if (
        registration === undefined ||
        registration.state !== "applied" ||
        registration.host_id !== runtime.host_id ||
        registration.mode !== runtime.mode ||
        registration.config_space !== runtime.config_space ||
        registration.adapter_id !== runtime.adapter_id ||
        registration.adapter_version !== runtime.adapter_version ||
        registration.implementation_hash !== runtime.implementation_hash
      ) {
        return err(failure("E_ROOT_UNAVAILABLE", "registration", "applied_registration_required"));
      }

      let event: EventRow | undefined;
      try {
        event = deps.connection
          .prepare<EventRow>(
            `SELECT event_id, event_key, task_id, branch_id, session_id, host_id,
                    config_space, content_hash
               FROM event_log
              WHERE event_id = :event_id`
          )
          .get({ event_id: input.event_id });
      } catch {
        return err(internalFailure("capture_root.event_read_failed"));
      }
      if (event === undefined) {
        return err(failure("E_SOURCE_NOT_FOUND", "event_id", "committed_event_required"));
      }
      if (event.host_id !== runtime.host_id || event.config_space !== runtime.config_space) {
        return err(failure("E_CONFLICT", "event", "session_scope_mismatch"));
      }
      if (!isId(event.session_id, "sess")) {
        return err(internalFailure("capture_root.core_session_invalid"));
      }

      let coreSession: CoreSessionRow | undefined;
      try {
        coreSession = deps.connection
          .prepare<CoreSessionRow>(
            `SELECT session_id, host_id, config_space, external_session_id
               FROM session
              WHERE session_id = :session_id`
          )
          .get({ session_id: event.session_id });
      } catch {
        return err(internalFailure("capture_root.core_session_read_failed"));
      }
      if (
        coreSession === undefined ||
        coreSession.host_id !== runtime.host_id ||
        coreSession.config_space !== runtime.config_space ||
        coreSession.external_session_id === null ||
        coreSession.external_session_id.length === 0
      ) {
        return err(failure("E_CONFLICT", "session", "canonical_native_session_required"));
      }

      let scope: ReturnType<typeof parseScopeFromJson> = null;
      try {
        const op = deps.connection
          .prepare<{ scope_json: string }>(
            `SELECT scope_json
               FROM requirement_op
              WHERE source_event_id = :event_id AND status = 'applied'
              ORDER BY valid_from_event DESC, op_id DESC LIMIT 1`
          )
          .get({ event_id: input.event_id });
        if (op !== undefined) {
          scope = parseScopeFromJson(op.scope_json);
          if (scope === null) {
            return err(failure("E_SCHEMA", "scope", "valid_requirement_scope"));
          }
        }
      } catch {
        return err(internalFailure("capture_root.scope_read_failed"));
      }

      let taskProject: string | null = null;
      try {
        const task = deps.connection
          .prepare<TaskRow>("SELECT project_id FROM task WHERE task_id = :task_id")
          .get({ task_id: event.task_id });
        taskProject = task === undefined ? null : asNullableString(task, "project_id");
      } catch {
        return err(internalFailure("capture_root.task_read_failed"));
      }

      const eventKey = event.event_key;
      if (!isHash(eventKey)) {
        return err(internalFailure("capture_root.event_key_invalid"));
      }
      if (!isHash(upload.payload_hash)) {
        return err(failure("E_ROOT_UNAVAILABLE", "upload", "complete_upload_context_required"));
      }
      const contentHash =
        event.content_hash === null
          ? null
          : isHash(event.content_hash)
            ? event.content_hash
            : null;
      const rawHash = upload.payload_hash;
      const registrationHash = runtime.registration_hash;
      const implementationHash = runtime.implementation_hash;
      if (!isHash(rawHash) || !isHash(registrationHash) || !isHash(implementationHash)) {
        return err(internalFailure("capture_root.session_identity_invalid"));
      }
      const beforeContexts = stop();
      if (beforeContexts !== null) return err(beforeContexts);
      const selection = await deps.contexts({
        event_id: input.event_id,
        event_key: eventKey,
        raw_hash: rawHash,
        content_hash: contentHash,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        deadline_ms: remaining(),
        identity: {
          session_id: uploadSessionId,
          registration_hash: registrationHash,
          host_id: runtime.host_id,
          mode: runtime.mode,
          config_space: runtime.config_space,
          adapter_id: runtime.adapter_id,
          adapter_version: runtime.adapter_version,
          implementation_hash: implementationHash,
          native_session_id: coreSession.external_session_id
        }
      });
      if (!selection.ok) {
        switch (selection.reason) {
          case "root_missing":
            return err(failure("E_ROOT_NOT_FOUND", "root", "contained_approved_root_required"));
          case "cwd_missing":
          case "scope_unavailable":
          case "registration_unavailable":
          case "missing":
          case "identity_mismatch":
            return err(
              failure("E_ROOT_UNAVAILABLE", "source_context", "source_context_unavailable")
            );
          case "unretrievable":
          case "lookup_error":
            return err(selection.error);
          case "hash_mismatch":
          case "malformed_extra":
          case "multiple_snapshots":
          case "frame_mismatch":
            return err(selection.error);
          default:
            return err(selection.error);
        }
      }
      const afterContexts = stop();
      if (afterContexts !== null) return err(afterContexts);
      const context = selection.value;
      const rootId = context.root.root_id;
      const rootPath = approvedRoots.get(rootId);
      if (rootPath === undefined || deps.registry === null) {
        return err(failure("E_ROOT_NOT_FOUND", "root", "contained_approved_root_required"));
      }
      const lookup = deps.registry.lookup(rootId);
      if (!lookup.ok) {
        return err(lookup.error);
      }
      if (lookup.value.approved_root !== rootPath) {
        return err(failure("E_ROOT_UNAVAILABLE", "approved_roots", "explicit_map_required"));
      }
      const entry = lookup.value;
      let row: RootRow | undefined;
      try {
        row = deps.connection
          .prepare<RootRow>(
            `SELECT root_id, registration_hash, host_id, mode, config_space, adapter_id,
                    native_root_ref, identity_kind, device_id, file_id, registered_at,
                    row_version, project_id
               FROM root_registration
              WHERE root_id = :root_id`
          )
          .get({ root_id: rootId });
      } catch {
        return err(internalFailure("capture_root.root_read_failed"));
      }
      if (row === undefined) {
        return err(failure("E_ROOT_NOT_FOUND", "root", "contained_approved_root_required"));
      }
      if (!sameRootRow(entry, row)) {
        return err(failure("E_CONFLICT", "root", "root_registration_registry_mismatch"));
      }
      if (
        row.host_id !== runtime.host_id ||
        row.mode !== runtime.mode ||
        row.config_space !== runtime.config_space ||
        row.adapter_id !== runtime.adapter_id
      ) {
        return err(failure("E_ROOT_UNAVAILABLE", "root", "session_scope_mismatch"));
      }
      const projectId = asNullableString(row, "project_id");
      if (scope !== null && scope.project_ids.length > 0) {
        if (projectId === null || !scope.project_ids.includes(projectId)) {
          return err(failure("E_ROOT_NOT_FOUND", "root", "scope_project_required"));
        }
      }
      if (taskProject !== null && projectId !== taskProject) {
        return err(failure("E_ROOT_UNAVAILABLE", "root", "task_project_mismatch"));
      }
      const beforeResolver = stop();
      if (beforeResolver !== null) return err(beforeResolver);
      const live = await deps.resolver.resolve({
        root_id: rootId,
        request_id: newId("ipc"),
        deadline_ms: remaining(),
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      if (!live.ok) return live;
      const afterResolver = stop();
      if (afterResolver !== null) return err(afterResolver);
      const pin = live.value.root_identity_pin;
      if (
        live.value.approved_root !== rootPath ||
        pin.root_id !== rootId ||
        pin.identity_kind !== context.root.identity_kind ||
        pin.device_id !== context.root.device_id ||
        pin.file_id !== context.root.file_id
      ) {
        return err(failure("E_ROOT_UNAVAILABLE", "root", "live_pin_mismatch"));
      }
      return ok({
        root_id: rootId,
        root_path: rootPath,
        root_registration_hash: entry.registration_hash,
        host_id: hostId,
        mode: hostMode,
        config_space: runtime.config_space,
        session_id: uploadSessionId,
        session_state: runtime.state,
        working_directory: join(rootPath, context.cwd_rel),
        project_id: projectId,
        identity_kind: pin.identity_kind,
        device_id: pin.device_id,
        file_id: pin.file_id
      });
    }
  };
}
