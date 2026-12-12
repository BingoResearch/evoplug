/**
 * Kernel-private host source context preparation.
 *
 * This module owns the decision of which approved root a real attempt's cwd
 * belongs to. It reads only the typed session, the ready-attempt observation,
 * the normalized event native, the declared requirement scope and the
 * authenticated root registry. Absolute paths never leave this module as
 * anything except the existing IO/root inputs.
 */

import { isAbsolute, relative } from "node:path";

import {
  makeErrorEnvelope,
  ok,
  type ErrorEnvelope,
  type Hash,
  type Result
} from "@evoplug/core";
import type { RequirementScope } from "@evoplug/ledger";

import type {
  PreparedHostSourceContextInput
} from "./host-source-context.js";
import type {
  HostReadyCwdObservation,
  HostRuntimeSessionRow
} from "./host-runtime.js";
import type { RootRegistry } from "./root-registry.js";

export interface HostSourceContextPreparerDeps {
  /**
   * Trusted root authorization. A function is read exactly once per prepare
   * call, so one upload attempt uses one immutable snapshot. A plain map keeps
   * the historical injected-map form.
   */
  readonly approved_roots: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string>);
  readonly registry: Pick<RootRegistry, "lookup">;
  readonly root_project_id: (rootId: string) => Result<string | null, ErrorEnvelope>;
  readonly now: () => number;
}

export interface HostSourceContextPrepareInput {
  readonly session: HostRuntimeSessionRow;
  readonly observation: HostReadyCwdObservation;
  readonly native_session_id: string;
  readonly requirement_scope: RequirementScope | null;
  readonly raw_hash: Hash;
  readonly content_hash: Hash | null;
}

export function containsCapturePath(rootPath: string, cwd: string): boolean {
  const rel = relative(rootPath, cwd);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function createHostSourceContextPreparer(
  deps: HostSourceContextPreparerDeps
): (
  input: HostSourceContextPrepareInput
) => Result<PreparedHostSourceContextInput | null, ErrorEnvelope> {
  return (input) => {
    // Probe/evaluator sessions never bind a user native or a source context.
    if (input.session.session_role !== "host_session") return ok(null);
    const session = input.session;
    const auth_session = {
      session_id: session.session_id,
      session_role: "host_session" as const,
      host_id: session.host_id,
      mode: session.mode,
      config_space: session.config_space,
      registration_hash: session.registration_hash,
      adapter_id: session.adapter_id,
      adapter_version: session.adapter_version,
      implementation_hash: session.implementation_hash,
      artifact_hash: session.artifact_hash,
      config_hash: session.config_hash,
      started_at: session.started_at,
      // This is the normalized event native, not the session row (which can be
      // null/old for a resident first input) and not the ready observation.
      native_session_id: input.native_session_id
    };
    const expected = {
      session_nonce: input.observation.session_nonce,
      pid: input.observation.pid,
      started_at: input.observation.started_at,
      working_directory: session.working_directory,
      registration_hash: session.registration_hash,
      artifact_hash: session.artifact_hash,
      config_hash: session.config_hash
    };
    const base = {
      auth_session,
      raw_hash: input.raw_hash,
      content_hash: input.content_hash,
      accepted_at: deps.now(),
      expected
    };
    const unavailable = (
      reason:
        | "cwd_missing"
        | "root_missing"
        | "scope_unavailable"
        | "registration_unavailable"
    ): Result<PreparedHostSourceContextInput, ErrorEnvelope> =>
      ok({
        ...base,
        root: null,
        cwd_rel: null,
        cwd_provenance: "unavailable",
        reason
      });
    if (input.native_session_id.length === 0) {
      return unavailable("registration_unavailable");
    }
    const scope = input.requirement_scope;
    if (scope === null) {
      // No real scope was available for this attempt. Never invent one or pick
      // a root from an unrelated namespace.
      return unavailable("scope_unavailable");
    }
    if (scope.hosts.length > 0 && !scope.hosts.includes(session.host_id)) {
      return unavailable("scope_unavailable");
    }
    const provided = input.observation.provided_cwd;
    if (provided === null || !isAbsolute(provided)) {
      return unavailable("cwd_missing");
    }
    // One immutable authorization snapshot for this prepare call, taken only
    // after a provided absolute cwd proves the attempt is worth resolving.
    const approvedRoots =
      typeof deps.approved_roots === "function"
        ? deps.approved_roots()
        : deps.approved_roots;
    let selected:
      | { readonly root_path: string; readonly pin: PreparedHostSourceContextInput["root"] }
      | null = null;
    for (const [rootId, rootPath] of approvedRoots) {
      if (!isAbsolute(rootPath)) continue;
      const lookup = deps.registry.lookup(rootId);
      if (!lookup.ok) {
        // A missing root is not a usable candidate. Any other registry failure
        // is propagated so another root cannot hide it.
        if (lookup.error.code === "E_ROOT_NOT_FOUND") continue;
        return { ok: false, status: "rejected", error: lookup.error };
      }
      const entry = lookup.value;
      if (entry.approved_root !== rootPath) {
        // The explicit map and the live registry disagree. Do not silently
        // fall through to a different root.
        return unavailable("registration_unavailable");
      }
      if (
        entry.host_id !== session.host_id ||
        entry.mode !== session.mode ||
        entry.config_space !== session.config_space ||
        entry.adapter_id !== session.adapter_id
      ) {
        continue;
      }
      if (scope.project_ids.length > 0) {
        const project = deps.root_project_id(rootId);
        if (!project.ok) {
          return { ok: false, status: "rejected", error: project.error };
        }
        if (project.value === null || !scope.project_ids.includes(project.value)) continue;
      }
      if (!containsCapturePath(rootPath, provided)) continue;
      if (selected === null || rootPath.length > selected.root_path.length) {
        selected = {
          root_path: rootPath,
          pin: {
            schema_version: "rsi.root_identity/1",
            root_id: entry.root_id,
            identity_kind: entry.identity_kind,
            device_id: entry.device_id,
            file_id: entry.file_id
          }
        };
      }
    }
    if (selected === null) {
      return unavailable("root_missing");
    }
    return ok({
      ...base,
      root: selected.pin,
      cwd_rel: relative(selected.root_path, provided),
      cwd_provenance: "provided",
      reason: null
    });
  };
}

export function hostSourceContextProjectReadError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_IO",
    category: "storage",
    message_key: "error.io.failed",
    stage: "host_source_context",
    retryable: false,
    side_effect: "none",
    details: { kind: "none" }
  });
}
