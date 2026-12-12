/**
 * Host-owned Jev provisioning ABI.
 *
 * Provisioning is an explicit write operation: the host supplies the typed
 * service-profile and capability inputs, while the kernel persists the profile,
 * capability and derived semantic validator through the EVD state-row writer.
 * Credential values are not part of this input or any durable row.
 */

import {
  buildJevServiceProfile,
  buildSemanticBackendCapability,
  buildSemanticValidationBinding,
  type EvdStateWritePort,
  type JevServiceProfile,
  type JevServiceProfileInput,
  type SemanticBackendCapability,
  type SemanticCapabilityInput,
  type SemanticValidationBinding
} from "@evoplug/evidence";
import { canonicalJsonText, type ErrorEnvelope, type JsonValue, type Result } from "@evoplug/core";
import type { SqlRow, SqliteConnection } from "@evoplug/storage";

export interface JevProvisioningInput {
  readonly profile: JevServiceProfileInput;
  readonly capability: SemanticCapabilityInput;
  readonly now: number;
  readonly expected_profile_version: number | null;
  readonly expected_capability_version: number | null;
  /**
   * Optional read connection. With it an already persisted, identical binding
   * is returned as `existing` instead of being rewritten; a repeated
   * `configure jev` must not collide with its own validator row.
   */
  readonly connection?: SqliteConnection | undefined;
}

interface JevProvisioningResult {
  readonly profile: Omit<JevServiceProfile, "profile_id" | "profile_version" | "created_at">;
  readonly capability: SemanticBackendCapability;
  readonly validator: SemanticValidationBinding;
}

type ProvisionFailure = {
  readonly ok: false;
  readonly status: "rejected";
  readonly commit_state: "not_written" | "unknown_recovery_required";
  readonly error: ErrorEnvelope;
};

function failure(outcome: {
  readonly ok: false;
  readonly commit_state: "not_written" | "unknown_recovery_required";
  readonly error: ErrorEnvelope;
}): ProvisionFailure {
  return {
    ok: false,
    status: "rejected",
    commit_state: outcome.commit_state,
    error: outcome.error
  };
}

interface ExistingProfileBinding {
  readonly profile_exists: boolean;
  readonly profile_matches: boolean;
  readonly capability_exists: boolean;
  readonly capability_matches: boolean;
  readonly validator_exists: boolean;
  /** Latest stored version per content key, used when the caller passes none. */
  readonly profile_max_version: number | null;
  readonly capability_max_version: number | null;
}

const NO_EXISTING_BINDING: ExistingProfileBinding = {
  profile_exists: false,
  profile_matches: false,
  capability_exists: false,
  capability_matches: false,
  validator_exists: false,
  profile_max_version: null,
  capability_max_version: null
};

function latestBody(
  connection: SqliteConnection,
  schema: string,
  key: string
): { readonly body: JsonValue; readonly version: number } | null {
  const row = connection
    .prepare<SqlRow>(
      `SELECT body_json, profile_version FROM evd_service_profile
        WHERE json_extract(body_json, '$.schema_version') = :schema
          AND profile_key = :profile_key
        ORDER BY profile_version DESC
        LIMIT 1`
    )
    .get({ schema, profile_key: key });
  if (row === undefined) return null;
  const raw = row["body_json"];
  const version = row["profile_version"];
  if (typeof raw !== "string" || typeof version !== "number") return null;
  let body: JsonValue;
  try {
    body = JSON.parse(raw) as JsonValue;
  } catch {
    return null;
  }
  return { body, version };
}

function maxVersion(connection: SqliteConnection, key: string): number | null {
  const row = connection
    .prepare<SqlRow>(
      `SELECT MAX(profile_version) AS max_version FROM evd_service_profile
        WHERE profile_key = :profile_key`
    )
    .get({ profile_key: key });
  const value = row?.["max_version"];
  return typeof value === "number" ? value : null;
}

function isJsonObject(value: JsonValue): value is Readonly<Record<string, JsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compares the content fields of a stored profile with the freshly built one. */
function profileMatches(stored: JsonValue, fresh: unknown): boolean {
  if (!isJsonObject(stored)) return false;
  const { profile_id: _id, profile_version: _version, created_at: _created, ...content } = stored;
  return canonicalJsonText(content as JsonValue) === canonicalJsonText(fresh as JsonValue);
}

function capabilityMatches(stored: JsonValue, fresh: unknown): boolean {
  return canonicalJsonText(stored) === canonicalJsonText(fresh as JsonValue);
}

function validatorExists(connection: SqliteConnection, validatorKey: string): boolean {
  const row = connection
    .prepare<SqlRow>(
      `SELECT 1 AS present FROM evd_validator_binding
        WHERE validator_binding_key = :validator_binding_key
        LIMIT 1`
    )
    .get({ validator_binding_key: validatorKey });
  return row !== undefined;
}

function readExistingBinding(
  connection: SqliteConnection | undefined,
  profileKey: string,
  profileContent: unknown,
  capabilityKey: string,
  capabilityContent: unknown,
  validatorKey: string
): ExistingProfileBinding {
  if (connection === undefined) return NO_EXISTING_BINDING;
  const profile = latestBody(connection, "rsi.jev_service_profile/1", profileKey);
  const capability = latestBody(connection, "rsi.semantic_backend_capability/1", capabilityKey);
  return {
    profile_exists: profile !== null,
    profile_matches: profile !== null && profileMatches(profile.body, profileContent),
    capability_exists: capability !== null,
    capability_matches: capability !== null && capabilityMatches(capability.body, capabilityContent),
    validator_exists: validatorExists(connection, validatorKey),
    profile_max_version: maxVersion(connection, profileKey),
    capability_max_version: maxVersion(connection, capabilityKey)
  };
}

/** Persists one complete Jev binding through the durable EVD writer. */
export async function provisionJevBinding(
  writer: EvdStateWritePort,
  input: JevProvisioningInput
): Promise<Result<JevProvisioningResult, ErrorEnvelope> &
  (| { readonly ok: true; readonly status: "ok"; readonly commit_state: "committed" | "existing"; readonly value: JevProvisioningResult }
   | ProvisionFailure)> {
  const profile = buildJevServiceProfile(input.profile);
  const capabilityRecord = buildSemanticBackendCapability(input.capability);
  const validator = buildSemanticValidationBinding({ capability: capabilityRecord, now: input.now });
  const existing = readExistingBinding(
    input.connection,
    profile.profile_key,
    profile,
    capabilityRecord.capability_key,
    capabilityRecord,
    validator.validator_binding_key
  );
  // A caller-supplied predecessor is a CAS precondition, so an identical body
  // only counts as "existing" when that version is still the latest.
  const profileCasSatisfied =
    input.expected_profile_version === null ||
    input.expected_profile_version === existing.profile_max_version;
  const capabilityCasSatisfied =
    input.expected_capability_version === null ||
    input.expected_capability_version === existing.capability_max_version;
  const unchanged =
    profileCasSatisfied &&
    capabilityCasSatisfied &&
    existing.profile_exists &&
    existing.profile_matches &&
    existing.capability_exists &&
    existing.capability_matches &&
    existing.validator_exists;
  if (unchanged) {
    return {
      ok: true,
      status: "ok",
      commit_state: "existing",
      value: { profile, capability: capabilityRecord, validator }
    };
  }

  let profileCommit: "committed" | "existing" = "existing";
  if (!(existing.profile_exists && existing.profile_matches)) {
    // No caller-supplied predecessor means "supersede whatever is stored":
    // allocate max+1 so a changed credential, route or model still persists.
    const profileWrite = await writer.writeServiceProfile({
      profile,
      expected_previous_version: input.expected_profile_version ?? existing.profile_max_version
    });
    if (!profileWrite.ok) return failure(profileWrite);
    profileCommit = profileWrite.commit_state;
  }

  let capabilityCommit: "committed" | "existing" = "existing";
  if (!(existing.capability_exists && existing.capability_matches)) {
    const capabilityWrite = await writer.writeSemanticBackendCapability({
      capability: capabilityRecord,
      expected_previous_version: input.expected_capability_version ?? existing.capability_max_version
    });
    if (!capabilityWrite.ok) return failure(capabilityWrite);
    capabilityCommit = capabilityWrite.commit_state;
  }

  let validatorCommit: "committed" | "existing" = "existing";
  if (!existing.validator_exists) {
    const validatorWrite = await writer.writeSemanticValidationBinding({ binding: validator });
    if (!validatorWrite.ok) return failure(validatorWrite);
    validatorCommit = validatorWrite.commit_state;
  }

  return {
    ok: true,
    status: "ok",
    commit_state:
      profileCommit === "committed" ||
      capabilityCommit === "committed" ||
      validatorCommit === "committed"
        ? "committed"
        : "existing",
    value: { profile, capability: capabilityRecord, validator }
  };
}
