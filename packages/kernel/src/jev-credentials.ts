/**
 * Jev credential and persisted-profile helpers shared by `serve`, `setup jev`
 * and `status`.
 *
 * A Jev key may live in one of two places, both named by the persisted
 * `credential_ref`:
 *
 *   - `env:<NAME>`   the invoking process already carries the value;
 *   - `secret:jev`   the value is in `$EVOPLUG_HOME/secrets/jev.key` (0600),
 *                    written by `evolve setup jev --jev-key-stdin`.
 *
 * Nothing here ever returns a key to a caller that prints it. The two read
 * helpers are used by the transport resolver only.
 */

import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ErrorEnvelope, type Result } from "@evoplug/core";
import { createSqliteDriver, openConfiguredConnection } from "@evoplug/storage";
import { homeLayout } from "./home.js";
import { kernelError } from "./errors.js";

export const JEV_SECRET_DIR_NAME = "secrets";
export const JEV_SECRET_FILE_NAME = "jev.key";
export const JEV_CREDENTIAL_REF = "secret:jev";

const SECRET_DIR_MODE = 0o700;
const SECRET_FILE_MODE = 0o600;

export function jevSecretDir(home: string): string {
  return join(home, JEV_SECRET_DIR_NAME);
}

export function jevSecretPath(home: string): string {
  return join(jevSecretDir(home), JEV_SECRET_FILE_NAME);
}

/** Writes the key atomically at 0600 inside a 0700 directory. */
export async function writeJevSecret(
  home: string,
  value: string
): Promise<Result<void, ErrorEnvelope>> {
  if (value.length === 0) {
    return { ok: false, status: "rejected", error: kernelError("E_SCHEMA", {
      details: { kind: "field", path: "jev-key-stdin", rule: "empty_secret" }
    }) };
  }
  const directory = jevSecretDir(home);
  const path = jevSecretPath(home);
  const temporary = `${path}.tmp-${String(process.pid)}`;
  try {
    await mkdir(directory, { recursive: true, mode: SECRET_DIR_MODE });
    await chmod(directory, SECRET_DIR_MODE);
    await writeFile(temporary, value, { encoding: "utf8", mode: SECRET_FILE_MODE });
    await chmod(temporary, SECRET_FILE_MODE);
    await rename(temporary, path);
    await chmod(path, SECRET_FILE_MODE);
    return { ok: true, status: "ok", value: undefined };
  } catch {
    await rm(temporary, { force: true }).catch((): void => undefined);
    return { ok: false, status: "rejected", error: kernelError("E_IO", {
      details: { kind: "field", path: JEV_SECRET_FILE_NAME, rule: "write_failed" }
    }) };
  }
}

/** Reads the key for the transport resolver only. Missing or empty is null. */
export async function readJevSecret(home: string): Promise<string | null> {
  const state = await readJevSecretState(home);
  return state.status === "present" ? state.value : null;
}

export interface JevSecretState {
  /** `permissions` means the file or its directory is group/other accessible. */
  readonly status: "present" | "missing" | "permissions";
  readonly value: string | null;
}

/** Metadata-only view used by status and doctor. It never opens the key file. */
export interface JevSecretMetadataState {
  readonly status: "present" | "missing" | "permissions";
}

function permissionsTooWide(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

/**
 * Checks the key directory and file using stat metadata only. The returned
 * state says whether a regular private file exists without reading its bytes.
 */
export async function inspectJevSecretMetadata(home: string): Promise<JevSecretMetadataState> {
  const directory = jevSecretDir(home);
  const path = jevSecretPath(home);
  if (process.platform === "win32") {
    try {
      const fileStats = await stat(path);
      return fileStats.isFile() ? { status: "present" } : { status: "permissions" };
    } catch {
      return { status: "missing" };
    }
  }
  try {
    const dirStats = await stat(directory);
    if (!dirStats.isDirectory() || permissionsTooWide(dirStats.mode)) {
      return { status: "permissions" };
    }
  } catch {
    return { status: "missing" };
  }
  try {
    const fileStats = await stat(path);
    if (!fileStats.isFile() || permissionsTooWide(fileStats.mode)) {
      return { status: "permissions" };
    }
    return { status: "present" };
  } catch {
    return { status: "missing" };
  }
}

/**
 * Reads the key only when both the file (0600) and its directory (0700) are
 * private. A wider mode is refused rather than silently read, so a leaked key
 * copy cannot be used as if it were the protected one.
 */
export async function readJevSecretState(home: string): Promise<JevSecretState> {
  const metadata = await inspectJevSecretMetadata(home);
  if (metadata.status !== "present") return { ...metadata, value: null };
  try {
    const value = await readFile(jevSecretPath(home), "utf8");
    const trimmed = value.replace(/\r?\n$/u, "");
    return trimmed.length === 0
      ? { status: "missing", value: null }
      : { status: "present", value: trimmed };
  } catch {
    return { status: "missing", value: null };
  }
}

/** Human hint for a rejected key file; never includes the key value. */
export function jevSecretPermissionHint(home: string): string {
  return `secrets/jev.key 或 secrets/ 目录权限过宽：请运行 chmod 600 ${jevSecretPath(home)} 与 chmod 700 ${jevSecretDir(home)}`;
}

/**
 * Normalizes a stored or supplied Jev credential into the `Authorization`
 * header value. A value that already carries the `Bearer` scheme is kept
 * verbatim (some gateways document the full header), while a raw key gets the
 * scheme prepended. `serve` and the `setup jev` self-check share this so the
 * same credential reaches a provider identically on both paths.
 */
export function normalizeJevAuthorizationHeader(value: string): string {
  return /^Bearer\s/u.test(value) ? value : `Bearer ${value}`;
}

export async function removeJevSecret(home: string): Promise<void> {
  await rm(jevSecretPath(home), { force: true }).catch((): void => undefined);
}

export interface PersistedJevProfile {
  readonly profile_key: string;
  readonly provider: string;
  readonly base_url: string;
  readonly route: string;
  readonly requested_model: string;
  readonly credential_ref: string;
}

/**
 * Reads the latest persisted Jev service profile. This is deliberately a
 * direct body read: `serve` needs the endpoint host and credential reference
 * before the composed evidence binding exists, and it never trusts the row for
 * dispatch identity (the composed transport still re-resolves the binding).
 */
export async function readPersistedJevProfile(
  home: string
): Promise<PersistedJevProfile | null> {
  const opened = openConfiguredConnection(
    createSqliteDriver(),
    homeLayout(home).db_path,
    { readOnly: true }
  );
  if (!opened.ok) return null;
  try {
    const row = opened.value.connection
      .prepare<{ profile_key: string; body_json: string }>(
        // Versions are allocated per `profile_key`, so two endpoint routes can
        // both sit at v1. Recency is the write time, with the rowid keeping
        // same-millisecond writes ordered.
        `SELECT profile_key, body_json
           FROM evd_service_profile
          WHERE json_extract(body_json, '$.schema_version') = 'rsi.jev_service_profile/1'
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`
      )
      .get();
    if (row === undefined) return null;
    let body: unknown;
    try {
      body = JSON.parse(row.body_json) as unknown;
    } catch {
      return null;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const record = body as Record<string, unknown>;
    const baseUrl = record["base_url"];
    const route = record["route"];
    const credentialRef = record["credential_ref"];
    const requestedModel = record["requested_model"];
    const provider = record["provider"];
    if (
      typeof baseUrl !== "string" ||
      baseUrl.length === 0 ||
      typeof route !== "string" ||
      route.length === 0 ||
      typeof credentialRef !== "string" ||
      credentialRef.length === 0 ||
      typeof requestedModel !== "string" ||
      requestedModel.length === 0 ||
      typeof provider !== "string"
    ) {
      return null;
    }
    return {
      profile_key: row.profile_key,
      provider,
      base_url: baseUrl,
      route,
      requested_model: requestedModel,
      credential_ref: credentialRef
    };
  } catch {
    return null;
  } finally {
    opened.value.connection.close();
  }
}

/** Hostname of a persisted endpoint; null for a malformed or non-http URL. */
export function jevEndpointHost(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export interface JevConfigurationState {
  /** `configured` means a Jev service profile exists, regardless of its key. */
  readonly status: "configured" | "not_configured";
  readonly credential_ref: string | null;
  readonly credential_kind: "secret" | "env" | null;
  readonly endpoint_host: string | null;
  /**
   * Key-file projection. Present for `secret:jev` profiles and for a home
   * with no profile; an `env:<NAME>` profile reports `env_name` instead,
   * because the key file is not the credential it uses.
   */
  readonly key_present?: boolean;
  readonly key_status?: "present" | "missing" | "permissions";
  /** Present only when the key file exists but is not private enough. */
  readonly key_reason?: "key_file_permissions";
  /** Environment variable an `env:` profile resolves at dispatch time. */
  readonly env_name?: string;
  /** Actionable hint; never contains a key or an environment value. */
  readonly hint?: string;
}

/**
 * Status projection used by `evolve status` and the serve summary. It never
 * reports the key or whether an `env:` variable currently has a value.
 */
export async function readJevConfigurationState(
  home: string
): Promise<JevConfigurationState> {
  const profile = await readPersistedJevProfile(home);
  const secret = await inspectJevSecretMetadata(home);
  const keyPresent = secret.status === "present";
  const keyFields = {
    key_present: keyPresent,
    key_status: secret.status,
    ...(secret.status === "permissions"
      ? {
          key_reason: "key_file_permissions" as const,
          hint: jevSecretPermissionHint(home)
        }
      : {})
  };
  if (profile === null) {
    return {
      status: "not_configured",
      credential_ref: null,
      credential_kind: null,
      endpoint_host: null,
      ...keyFields
    };
  }
  const credentialKind = profile.credential_ref === JEV_CREDENTIAL_REF
    ? "secret"
    : profile.credential_ref.startsWith("env:")
      ? "env"
      : null;
  if (credentialKind === "env") {
    const envName = profile.credential_ref.slice("env:".length);
    return {
      status: "configured",
      credential_ref: profile.credential_ref,
      credential_kind: "env",
      endpoint_host: jevEndpointHost(profile.base_url),
      env_name: envName,
      hint: `该 profile 从环境变量 ${envName} 读取凭据；serve 启动时该变量为空会报告 blocked`
    };
  }
  return {
    status: "configured",
    credential_ref: profile.credential_ref,
    credential_kind: credentialKind,
    endpoint_host: jevEndpointHost(profile.base_url),
    ...keyFields
  };
}
