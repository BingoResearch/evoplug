/**
 * Local command bridge for `evolve` (DD-FND-101, DD-FND-102).
 *
 * `apps/cli` may only import `@evoplug/core` and `@evoplug/ipc` (DD-FND-021), so
 * every command that needs the storage, kernel or home bootstrap runs here.
 * The CLI spawns this file with the resolved home and the parsed command as a
 * JSON request on argv/stdin, and reads exactly one JSON response from stdout.
 *
 * The bridge never fabricates success. Commands whose implementation needs a
 * capability this build does not ship (HOST adapter registration, REV review
 * services, the storage export/import package format) answer a structured
 * `E_INTERNAL` with the missing capability named in the diagnostic.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ErrorEnvelope, type FailureStatus, type Hash, type HostId, type JsonValue, type Result } from "@evoplug/core";
import { canonicalHash, canonicalJsonText, err, hashBytes, isHash, makeErrorEnvelope, newId, ok, systemClock, toJsonValue } from "@evoplug/core";
import { PRODUCT_VERSION } from "@evoplug/core";
export { PRODUCT_VERSION };
import type { HostInstallApprovalPort, HostMode } from "@evoplug/core/host";
import { createOriginProofPort } from "@evoplug/core/host";
import {
  createGrant,
  grantIssueSubjectHash,
  grantRevokeSubjectHash,
  revokeGrant,
  toGrantPublicView,
  validateGrantIssueRequest
} from "@evoplug/kernel";
import {
  acquireWriterLock,
  attachHost,
  canonicalConfigJson,
  computeConfigContentHash,
  computeConfigVersion,
  createDefaultConfig,
  createHostStateRowAppendAdapter,
  createRuntimeProbeProducer,
  createSourceRefPort,
  shouldProbeOnAttach,
  createInstallApprovalConsumeHandler,
  createInstallApprovalGetHandler,
  createReviewService,
  createWriteApplyHandler,
  approveHostRoots,
  candidateRoot,
  createManagedRootResolver,
  ensureConfirmationRow,
  markAdopted,
  performAdoption,
  toHumanAttestationKind,
  readCandidate,
  candidateSkillName,
  candidateFullText,
  listPendingCandidateInfos,
  requeueCandidate,
  writePathOf,
  detachManagedBlock,
  registerManagedRoots,
  resolveManagedRootPath,
  revokeManagedRootsForHost,
  createDefaultEvidenceWriter,
  provisionJevBinding,
  JEV_CREDENTIAL_REF,
  readJevConfigurationState,
  writeJevSecret,
  FEATURE_FLAGS,
  PRODUCT_DEFAULT_FEATURE_FLAGS,
  OPTIONAL_FEATURE_FLAGS,
  isFeatureFlag,
  createSqliteHomeDatabasePort,
  createSqliteStatusPort,
  buildSystemStatus,
  activateStandingEgressPolicy,
  activeStandingEgressPolicyVersions,
  restoreStandingEgressPolicyActivation,
  resolveGenerationEgressPolicy,
  createTestModeMarker,
  detachHost,
  discoverMigrationsLocation,
  fieldError,
  findPlaintextSecret,
  homeLayout,
  hostManagedRoots,
  activeManagedDeclarations,
  initializeHome,
  internalError,
  kernelError,
  kernelLockPath,
  isProcessAlive,
  isWriterLockLive,
  oldHomeError,
  parseConfigText,
  readConfigFile,
  readInitCompleteMarker,
  readTestModeMarker,
  readWriterLock,
  revokeHostRuntimeSessions,
  testModeRequiresAllowEnv,
  writeFileAtomicDurable
} from "@evoplug/kernel";
import type {
  AuthorizationGrant,
  GrantIssueRequest,
  GrantRevokeRequest,
  EvoplugConfig,
  FeatureFlag,
  ReviewBackendPricing,
  HostAttachDeps,
  InitCompleteMarker,
  KernelReviewServices,
  JevProvisioningInput,
  MigrationsLocation,
  ReviewServiceError
} from "@evoplug/kernel";
import {
  BlobStore,
  JournalWriter,
  SCHEMA_MAJOR,
  activateConfigProfile as activateConfigProfileRecord,
  createSqliteDriver,
  createFndStateRowPort,
  createJournalCommitter,
  createTransactionRunner,
  exportHomeSnapshot,
  importHomeSnapshot,
  listJournalStates,
  openConfiguredConnection,
  readJournalFenceInDirectory,
  readSchemaMeta,
  snapshotHomeLayout
} from "@evoplug/storage";
import type { SqliteConnection } from "@evoplug/storage";
import type { SqlRow } from "@evoplug/storage";
import { IpcClient, isHostAttachProbeControl, type IpcResult } from "@evoplug/ipc";
import { runServe } from "./main.js";
import { attachDefaults, createHostAdapterRegistry, createPackagedGenerationRegistry, createProbeBindingDeclarationPort, setupDefaults } from "./host-registry.js";
import { HOST_COMPATIBILITY, isVersionInRange, readHostVersion } from "./host-version.js";
import {
  clearHostEnvironment,
  loadHostEnvironment,
  persistHostEnvironment,
  snapshotHostEnvironment,
  withHostCredentials
} from "./host-environment.js";
import { resolveGenerationExecutable } from "./review-generation.js";
import { attachedHosts, runGenerationProbe } from "./generation-probe.js";
import {
  addJevRouteHint,
  buildJevInputWithProbe,
  parseLimitsOptions,
  validateCredentialEnv,
  type JevWireOption
} from "./configure-input.js";
import { runJevSelfCheck } from "./jev-self-check.js";
import {
  mirrorOpenCodePluginDir,
  removeOpenCodePluginMirror,
  shouldMirrorOpenCodePluginDir
} from "./opencode-mirror.js";
import { installOpenCodeTuiPlugin, removeOpenCodeTuiPlugin } from "./opencode-tui.js";


import { isRecord as sharedIsRecord } from "@evoplug/core";

function isRecord(value: unknown): value is Record<string, unknown> {
  return sharedIsRecord(value);
}


/** `E_AUTH_DENIED` is a taxonomy root, not a kernel BY_CODE entry. */
function authDenied(rule: string, detailsPath = "authorization"): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_AUTH_DENIED",
    category: "authorization",
    message_key: "error.auth.denied",
    stage: "authorization",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path: detailsPath, rule }
  });
}

export const LOCAL_CLI_REQUEST_SCHEMA: "rsi.local_cli_request/1" = "rsi.local_cli_request/1";
export const LOCAL_CLI_RESULT_SCHEMA: "rsi.local_cli_result/1" = "rsi.local_cli_result/1";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNAVAILABLE = 3;
export const EXIT_CONFLICT = 4;
export const EXIT_DEGRADED = 5;
export const EXIT_CANCELLED = 130;

export type LocalCliOptionValue = string | true;

export interface LocalCliRequest {
  readonly schema_version: "rsi.local_cli_request/1";
  /** Command id from `apps/cli/src/commands.ts`, e.g. `skills.diff`. */
  readonly command: string;
  readonly positionals: readonly string[];
  readonly options: Readonly<Record<string, LocalCliOptionValue>>;
  readonly home: string;
  readonly json: boolean;
}

type LocalCliOutcome =
  | {
      readonly schema_version: "rsi.local_cli_result/1";
      readonly ok: true;
      readonly status: "ok";
      readonly value: JsonValue;
      readonly exit_code: number;
    }
  | {
      readonly schema_version: "rsi.local_cli_result/1";
      readonly ok: false;
      readonly status: FailureStatus;
      readonly error: ErrorEnvelope;
      readonly exit_code: number;
      readonly diagnostic?: string;
    };

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

function success(value: JsonValue, exitCode: number = EXIT_OK): LocalCliOutcome {
  return {
    schema_version: LOCAL_CLI_RESULT_SCHEMA,
    ok: true,
    status: "ok",
    value,
    exit_code: exitCode
  };
}

function failure(
  status: FailureStatus,
  error: ErrorEnvelope,
  exitCode: number,
  diagnostic?: string
): LocalCliOutcome {
  const base = {
    schema_version: LOCAL_CLI_RESULT_SCHEMA,
    ok: false as const,
    status,
    error,
    exit_code: exitCode
  };
  return diagnostic === undefined ? base : { ...base, diagnostic };
}

function unsupported(command: string, reason: string): LocalCliOutcome {
  return failure(
    "rejected",
    internalError(`kernel.local_cli_capability_unavailable:${command}`),
    EXIT_UNAVAILABLE,
    reason
  );
}
void unsupported;

const INPUT_CODES: ReadonlySet<string> = new Set([
  "E_SCHEMA",
  "E_CLI_UNKNOWN_COMMAND",
  "E_EGRESS_REQUEST_PREIMAGE",
  "E_EGRESS_REQUEST_INVALID"
]);

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "E_HOME_INCOMPATIBLE",
  "E_SCHEMA_MAJOR_UNSUPPORTED",
  "E_LEGACY_READ_ONLY",
  "E_IPC_DISCONNECTED",
  "E_IPC_METHOD_UNKNOWN",
  "E_UNSUPPORTED",
  "E_TARGET_NOT_DECLARED",
  "E_ADAPTER_MISMATCH"
]);

const CONFLICT_CODES: ReadonlySet<string> = new Set([
  "E_INSTALL_CONFLICT",
  "E_UNINSTALL_NONMANAGED",
  "E_PATH_ESCAPE",
  "E_IPC_AUTH",
  "E_CONFLICT"
]);

/** Mirrors `apps/cli/src/exit-codes.ts` for bridge-owned commands. */
function exitCodeForFailure(status: FailureStatus, error: ErrorEnvelope): number {
  if (error.code === "E_CANCELLED") {
    return EXIT_CANCELLED;
  }
  switch (status) {
    case "conflict":
      return EXIT_CONFLICT;
    case "degraded":
    case "pending":
      return EXIT_DEGRADED;
    case "unknown":
      return EXIT_FAILED;
    case "rejected":
      break;
  }
  if (INPUT_CODES.has(error.code)) {
    return EXIT_USAGE;
  }
  if (UNAVAILABLE_CODES.has(error.code)) {
    return EXIT_UNAVAILABLE;
  }
  if (CONFLICT_CODES.has(error.code) || error.category === "authorization") {
    return EXIT_CONFLICT;
  }
  return EXIT_FAILED;
}

function ioExit(status: FailureStatus, error: ErrorEnvelope): number {
  if (error.code === "E_IO" || error.code === "E_STORAGE_IO" || error.code === "E_STORAGE_BUSY") {
    return EXIT_DEGRADED;
  }
  return exitCodeForFailure(status, error);
}

function stringOption(request: LocalCliRequest, name: string): string | null {
  const value = request.options[name];
  return typeof value === "string" ? value : null;
}

function flagOption(request: LocalCliRequest, name: string): boolean {
  return request.options[name] === true;
}

function missingOption(name: string): LocalCliOutcome {
  return failure("rejected", fieldError(`--${name}`, "missing_required"), EXIT_USAGE);
}

function migrationsLocation(): MigrationsLocation | null {
  return discoverMigrationsLocation(new URL("../..", import.meta.url));
}

function openHomeDatabase(home: string): Result<SqliteConnection, ErrorEnvelope> {
  const opened = openConfiguredConnection(createSqliteDriver(), homeLayout(home).db_path, {
    readOnly: false
  });
  if (!opened.ok) {
    return opened;
  }
  return { ok: true, status: "ok", value: opened.value.connection };
}

/**
 * Opens the current journal era for a local write path.
 *
 * The persisted `trusted_prefix_end`, `read_only` and `tail_state` come from
 * `journal_state`, so a writer never appends behind a durable frame whose
 * SQLite projection did not commit (DD-FND-059). These commands do not run
 * recovery themselves: when an era needs it the open fails closed and
 * `evolve serve` performs recovery first.
 */
export function openLocalJournalWriter(input: {
  readonly connection: SqliteConnection;
  readonly journal_dir: string;
}): Result<
  {
    readonly writer: JournalWriter;
    readonly journal_id: string;
    readonly relative_path: string;
  },
  ErrorEnvelope
> {
  const latest = listJournalStates(input.connection).at(-1);
  const journalId = latest?.journal_id ?? "journal-000001";
  const relativePath = latest?.relative_path ?? "journal-000001.rsij";
  const writer = JournalWriter.open({
    file_path: join(input.journal_dir, relativePath),
    journal_id: journalId,
    last_commit_seq: latest?.last_commit_seq ?? 0,
    trusted_prefix_end: latest?.trusted_prefix_end ?? 0,
    ...(latest === undefined
      ? {}
      : { read_only: latest.read_only === 1, tail_state: latest.tail_state }),
    shared_commit_seq: () => {
      const row = input.connection
        .prepare<{ last_commit_seq: number }>(
          "SELECT last_commit_seq FROM journal_state WHERE journal_id = :journal_id"
        )
        .get({ journal_id: journalId });
      return row === undefined ? 0 : Number(row.last_commit_seq);
    }
  });
  return writer.ok
    ? {
        ok: true,
        status: "ok",
        value: {
          writer: writer.value,
          journal_id: journalId,
          relative_path: relativePath
        }
      }
    : writer;
}

/**
 * Local FND install-approval port (DD-HOST-205).
 *
 * The local bridge has no IPC client, so it invokes the same FND handlers the
 * dispatcher would call. Consume still appends its journal frame through the
 * shared commit sequence before the SQL CAS; no approval is fabricated here.
 */
function createLocalApprovalPort(input: {
  readonly connection: SqliteConnection;
  readonly layout: ReturnType<typeof homeLayout>;
  readonly blob_store: BlobStore;
  readonly now: () => number;
}): Result<{ readonly port: HostInstallApprovalPort; readonly close: () => void }, ErrorEnvelope> {
  const opened = openLocalJournalWriter({
    connection: input.connection,
    journal_dir: input.layout.journal_dir
  });
  if (!opened.ok) {
    return opened;
  }
  const deps = {
    connection: input.connection,
    blob_store: input.blob_store,
    now: input.now,
    journal: {
      writer: opened.value.writer,
      relative_path: opened.value.relative_path
    }
  };
  const get = createInstallApprovalGetHandler(deps);
  const consume = createInstallApprovalConsumeHandler(deps);
  const context = (method: string, params: Record<string, unknown>): never =>
    ({
      request_id: newId("ipc"),
      method,
      params,
      client_id: "adp:00000000000000000000000000",
      client_kind: "cli",
      connection_id: "local-cli",
      remaining_ms: 30_000,
      signal: new AbortController().signal
    }) as never;
  return {
    ok: true,
    status: "ok",
    value: {
      port: {
        get(params) {
          return get(context("install.approval.get", { ...params }));
        },
        consume(params) {
          return consume(context("install.approval.consume", { ...params }));
        }
      },
      close: () => {
        opened.value.writer.close();
      }
    }
  };
}

/* ------------------------------------------------------------------ */
/* REV local commands                                                 */
/* ------------------------------------------------------------------ */

interface ReviewRuntime {
  readonly services: KernelReviewServices;
  readonly connection: SqliteConnection;
  readonly blobs: ReturnType<typeof BlobStore.open>;
}

function reviewErrorCategory(code: string): "usage" | "schema" | "version" | "not_found" | "policy" | "authorization" | "budget" | "deadline" | "source" | "conflict" | "storage" | "ipc" | "capacity" | "external" | "internal" {
  if (code === "E_AUTH_DENIED" || code === "E_AUTH_UNAVAILABLE" || code === "E_REVIEW_EGRESS_NOT_APPROVED") {
    return "authorization";
  }
  if (code === "E_SCHEMA") return "schema";
  if (code === "E_VERSION_BINDING") return "version";
  if (code === "E_WRITE_NOT_FOUND") return "not_found";
  if (code.startsWith("E_STORAGE")) return "storage";
  if (code.startsWith("E_REVIEW_BUDGET") || code === "E_REVIEW_BUDGET_EXHAUSTED") return "budget";
  if (code === "E_DEADLINE_EXCEEDED") return "deadline";
  if (code === "E_SOURCE_UNRETRIEVABLE" || code === "E_SOURCE_TOO_LARGE" || code === "E_REVIEW_SNAPSHOT_SOURCE_MISSING") {
    return "source";
  }
  if (code.includes("CONFLICT") || code.includes("FENCING") || code.includes("LEASE")) return "conflict";
  if (code.startsWith("E_REVIEW_") || code.startsWith("E_PROPOSAL_") || code.startsWith("E_EXPERIENCE_")) return "policy";
  return "internal";
}

/** Unknown adopted-experience id: a named not-found, never an internal crash. */
function writeNotFound(stage: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_WRITE_NOT_FOUND",
    category: "not_found",
    message_key: "error.e_write_not_found",
    stage,
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path: "write", rule: "id_not_found" }
  });
}

function reviewErrorEnvelope(error: ReviewServiceError): ErrorEnvelope {
  return makeErrorEnvelope({
    code: error.code as ErrorEnvelope["code"],
    category: reviewErrorCategory(error.code),
    message_key: `error.${error.code.toLowerCase()}`,
    stage: error.stage,
    retryable: error.retryable,
    side_effect: "none",
    details: { kind: "field", path: "review", rule: error.cause ?? error.code }
  });
}

function reviewFailureStatus(error: ReviewServiceError): FailureStatus {
  if (error.code === "E_AUTH_DENIED" || error.code === "E_AUTH_UNAVAILABLE") return "conflict";
  if (
    error.code === "E_REVIEW_BACKEND_UNAVAILABLE" ||
    error.code === "E_REVIEW_BUDGET_EXHAUSTED" ||
    error.code === "E_REVIEW_LEASE_EXPIRED" ||
    error.code === "E_HANDOFF_INCOMPLETE"
  ) {
    return "degraded";
  }
  return "rejected";
}

function reviewExitCode(error: ReviewServiceError): number {
  const category = reviewErrorCategory(error.code);
  if (category === "usage" || category === "schema") return EXIT_USAGE;
  if (category === "authorization" || category === "conflict") return EXIT_CONFLICT;
  if (category === "storage") return EXIT_DEGRADED;
  if (reviewFailureStatus(error) === "degraded") return EXIT_DEGRADED;
  return EXIT_FAILED;
}

async function openReviewRuntime(home: string, write: boolean): Promise<Result<ReviewRuntime, ErrorEnvelope>> {
  const config = await readConfigFile(home);
  if (!config.ok) {
    return { ok: false, status: config.status, error: config.error };
  }
  const opened = openHomeDatabase(home);
  if (!opened.ok) {
    return opened;
  }
  void write;
  const blobs = BlobStore.open(homeLayout(home).blobs_dir);
  const services = createReviewService({
    connection: opened.value,
    config: config.value,
    home,
    blob_store: blobs,
    now: () => Date.now()
  });
  return { ok: true, status: "ok", value: { services, connection: opened.value, blobs } };
}

async function runReview(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  const runtime = await openReviewRuntime(request.home, true);
  if (!runtime.ok) {
    await lock.value.release();
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const task = request.positionals[0] ?? null;
    const enqueued = await runtime.value.services.enqueueReview({ task });
    if (!enqueued.ok) {
      return failure(
        reviewFailureStatus(enqueued.error),
        reviewErrorEnvelope(enqueued.error),
        reviewExitCode(enqueued.error),
        enqueued.error.cause
      );
    }
    const value = enqueued.value;
    return success(
      {
        status: value.status,
        request_id: value.request_id,
        job_id: value.review_job_id,
        review_job_id: value.review_job_id,
        snapshot_id: value.snapshot_id,
        job_state: value.job_state,
        stage: value.stage,
        watermark: value.watermark,
        block_reason: value.block_reason ?? null
      },
      value.status === "blocked_no_backend" || value.job_state === "blocked_no_backend"
        ? EXIT_DEGRADED
        : EXIT_OK
    );
  } finally {
    runtime.value.connection.close();
    await lock.value.release();
  }
}

async function runSkillsPending(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const runtime = await openReviewRuntime(request.home, false);
  if (!runtime.ok) {
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const config = await readConfigFile(request.home);
    const ttl = config.ok && config.value.candidate !== undefined
      ? config.value.candidate.pending_ttl_ms
      : 14 * 24 * 60 * 60 * 1_000;
    const rows = listPendingCandidateInfos(runtime.value.connection, Date.now(), ttl);
    return success({
      status: "ok",
      count: rows.length,
      candidates: rows.map((row) => ({
        id: row.candidate_id,
        name: row.name,
        description: row.description,
        created_at: row.created_at,
        state: row.state
      }))
    });
  } finally {
    runtime.value.connection.close();
  }
}

async function runSkillsShow(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) {
    return missingOption("id");
  }
  const runtime = await openReviewRuntime(request.home, false);
  if (!runtime.ok) {
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const candidate = readCandidate(runtime.value.connection, id);
    if (candidate === null) {
      return failure("rejected", fieldError("id", "not_found"), EXIT_USAGE);
    }
    const content = candidateFullText(runtime.value.blobs, runtime.value.connection, candidate);
    return success({
      status: "ok",
      id: candidate.candidate_id,
      name: candidateSkillName(candidate),
      description: candidate.skill_description ?? "",
      change_kind: candidate.change_kind,
      target_path: candidate.target_path,
      content
    });
  } finally {
    runtime.value.connection.close();
  }
}

async function runSkillsAsk(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) {
    return missingOption("id");
  }
  const runtime = await openReviewRuntime(request.home, true);
  if (!runtime.ok) {
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const requeued = requeueCandidate(runtime.value.connection, id, Date.now());
    if (!requeued) {
      return failure("rejected", fieldError("id", "not_pending"), EXIT_USAGE);
    }
    return success({ status: "ok", id, scheduled: "next_session_start" });
  } finally {
    runtime.value.connection.close();
  }
}

async function runSkillsDiff(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) {
    return missingOption("id");
  }
  const runtime = await openReviewRuntime(request.home, false);
  if (!runtime.ok) {
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const diff = await runtime.value.services.skillDiff({ id });
    if (!diff.ok) {
      return failure(
        reviewFailureStatus(diff.error),
        reviewErrorEnvelope(diff.error),
        reviewExitCode(diff.error),
        diff.error.cause
      );
    }
    return success({
      status: diff.value.status,
      id: diff.value.id,
      kind: diff.value.kind,
      state: diff.value.state,
      diff_format: diff.value.diff_format ?? null,
      diff_ref: diff.value.diff_ref ?? null,
      diff_hash: diff.value.diff_hash ?? null,
      diff: diff.value.diff ?? null,
      target_object_type: diff.value.target_object_type ?? null,
      target_path_or_block: diff.value.target_path_or_block ?? null,
      experience_id: diff.value.experience_id ?? null
    });
  } finally {
    runtime.value.connection.close();
  }
}

async function runSkillsRevoke(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) {
    return missingOption("id");
  }
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  const runtime = await openReviewRuntime(request.home, true);
  if (!runtime.ok) {
    await lock.value.release();
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const revoked = await runtime.value.services.skillRevoke({ id, actor: "user" });
    if (!revoked.ok) {
      return failure(
        reviewFailureStatus(revoked.error),
        reviewErrorEnvelope(revoked.error),
        reviewExitCode(revoked.error),
        revoked.error.cause
      );
    }
    return success({
      status: revoked.value.status,
      id: revoked.value.id,
      kind: revoked.value.kind,
      lifecycle: revoked.value.lifecycle ?? null,
      state: revoked.value.state ?? null,
      row_version: revoked.value.row_version ?? null
    });
  } finally {
    runtime.value.connection.close();
    await lock.value.release();
  }
}

async function runSkillsResolve(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) {
    return missingOption("id");
  }
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  const runtime = await openReviewRuntime(request.home, true);
  if (!runtime.ok) {
    await lock.value.release();
    return failure(runtime.status, runtime.error, ioExit(runtime.status, runtime.error));
  }
  try {
    const resolved = await runtime.value.services.skillResolve({ id });
    if (!resolved.ok) {
      return failure(
        reviewFailureStatus(resolved.error),
        reviewErrorEnvelope(resolved.error),
        reviewExitCode(resolved.error),
        resolved.error.cause
      );
    }
    return success(
      {
        status: resolved.value.status,
        id: resolved.value.id,
        kind: resolved.value.kind,
        proposal_id: resolved.value.proposal_id ?? null,
        write_id: resolved.value.write_id ?? null,
        write_state: resolved.value.write_state ?? null,
        three_way_diff_ref: resolved.value.three_way_diff_ref ?? null,
        three_way_diff: resolved.value.three_way_diff ?? null,
        options: [...(resolved.value.options ?? [])],
        ...(resolved.value.status === "pending_manual_merge"
          ? {
              notice:
                "本版不落地三方合并：请先执行 evolve skills disable <id>，再手工处理冲突文件。"
            }
          : {})
      },
      resolved.value.status === "pending_manual_merge" ? EXIT_DEGRADED : EXIT_OK
    );
  } finally {
    runtime.value.connection.close();
    await lock.value.release();
  }
}

/* ------------------------------------------------------------------ */
/* Candidate confirmation, adoption and grants (local writer)         */
/* ------------------------------------------------------------------ */

async function readJsonOption(path: string): Promise<Result<unknown, ErrorEnvelope>> {
  try {
    return ok(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return err(fieldError(path, "invalid_json"));
  }
}


export async function runTestConfirm(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const candidateId = request.positionals[0];
  if (candidateId === undefined || candidateId.length === 0) return missingOption("candidate_id");
  const marker = await readTestModeMarker(request.home);
  if (!marker.ok) return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  if (marker.value === null) {
    return failure(
      "rejected",
      authDenied("not_a_test_mode_home", "--test-mode"),
      EXIT_CONFLICT
    );
  }
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  const layout = homeLayout(request.home);
  const blobs = BlobStore.open(layout.blobs_dir);
  const journal = openLocalJournalWriter({ connection: opened.value, journal_dir: layout.journal_dir });
  if (!journal.ok) {
    opened.value.close();
    await lock.value.release();
    return failure(journal.status, journal.error, ioExit(journal.status, journal.error));
  }
  try {
    const candidate = readCandidate(opened.value, candidateId);
    if (candidate === null) {
      return failure(
        "rejected",
        writeNotFound("skills_confirm"),
        EXIT_FAILED
      );
    }
    const root = candidateRoot(opened.value, candidate);
    if (!root.ok) return failure(root.status, root.error, exitCodeForFailure(root.status, root.error));
    const confirmation = ensureConfirmationRow(opened.value, candidate, root.value, Date.now());
    if (!confirmation.ok) {
      return failure(confirmation.status, confirmation.error, exitCodeForFailure(confirmation.status, confirmation.error));
    }
    const now = Date.now();
    const capabilityId = newId("cap");
    const evidence = {
      schema_version: "rsi.human_proof_evidence/1",
      capability_id: capabilityId,
      proof_kind: "test_backdoor_confirmation",
      subject: {
        kind: "control_plane",
        purpose: "grant_issue",
        subject_hash: confirmation.value.subject_hash
      },
      confirmed_at: now,
      nonce: newId("ipc", now)
    };
    const stored = await blobs.putSync(new TextEncoder().encode(canonicalJsonText(evidence as unknown as JsonValue)));
    if (!stored.ok) return failure(stored.status, stored.error, ioExit(stored.status, stored.error));
    try {
      opened.value
        .prepare(
          `INSERT INTO blob (
             blob_hash, byte_length, relative_path, state, verified_at,
             created_at, deleted_at, deletion_reason
           ) VALUES (
             :blob_hash, :byte_length, :relative_path, 'present', :now,
             :now, NULL, NULL
           )
           ON CONFLICT(blob_hash) DO UPDATE SET
             byte_length = excluded.byte_length,
             relative_path = excluded.relative_path,
             state = 'present',
             verified_at = excluded.verified_at,
             deleted_at = NULL,
             deletion_reason = NULL`
        )
        .run({
          blob_hash: stored.value.hash,
          byte_length: stored.value.byte_length,
          relative_path: `sha256/${stored.value.hash.replace(/^sha256:/u, "")}`,
          now
        });
    } catch {
      return failure("rejected", internalError("kernel.test_confirm_blob_projection_failed"), EXIT_FAILED);
    }
    const proof = {
      kind: "test_backdoor_confirmation" as const,
      capability_id: capabilityId,
      evidence_ref: `blob://${stored.value.hash}#bytes=0-${stored.value.byte_length}` as never,
      confirmed_at: now
    };
    const proofPort = createOriginProofPort({
      withTx: createTransactionRunner(opened.value).withTx,
      clock: systemClock,
      sourceRefs: createSourceRefPort({ connection: opened.value, blob_store: blobs }),
      test_mode: true
    });
    const committer = createJournalCommitter({
      writer: journal.value.writer,
      connection: opened.value,
      relative_path: journal.value.relative_path,
      now: () => Date.now()
    });
    const handler = createWriteApplyHandler({
      connection: opened.value,
      blob_store: blobs,
      now: () => Date.now(),
      home: request.home,
      layout,
      root_resolver: createManagedRootResolver(opened.value),
      journal: committer
    });
    const adopted = await performAdoption({
      connection: opened.value,
      home: request.home,
      blob_store: blobs,
      candidate_id: candidateId,
      proof,
      verify_proof: async (attestation, subjectHash) => {
        const verdict = await proofPort.verifyControlPlane({
          attestation: {
            schema_version: "rsi.human_attestation/1",
            kind: toHumanAttestationKind(attestation.kind),
            capability_id: attestation.capability_id as never,
            evidence_ref: attestation.evidence_ref as never,
            confirmed_at: attestation.confirmed_at
          },
          subject_hash: subjectHash,
          purpose: "grant_issue"
        });
        return verdict;
      },
      write_apply: (params, signal) =>
        handler({
          request_id: newId("ipc", Date.now()),
          method: "write.apply",
          params: params as never,
          client_id: newId("adp"),
          client_kind: "cli",
          connection_id: "local-cli",
          remaining_ms: 30_000,
          signal
        }).then((result) => result.ok ? ok(toJsonValue(result.value)) : result),
      policy_version: "policy:evoplug/1",
      now: () => Date.now()
    });
    if (!adopted.ok) {
      return failure(adopted.status, adopted.error, ioExit(adopted.status, adopted.error));
    }
    return success(toJsonValue({ ...adopted.value, attestation: "test_backdoor" }));
  } finally {
    journal.value.writer.close();
    opened.value.close();
    await lock.value.release();
  }
}

export async function runSkillsAdopt(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) return missingOption("id");
  const requestPath = stringOption(request, "request");
  if (requestPath === null) return missingOption("request");
  const parsed = await readJsonOption(requestPath);
  if (!parsed.ok) return failure(parsed.status, parsed.error, EXIT_USAGE);
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  const layout = homeLayout(request.home);
  const journal = openLocalJournalWriter({ connection: opened.value, journal_dir: layout.journal_dir });
  if (!journal.ok) {
    opened.value.close();
    await lock.value.release();
    return failure(journal.status, journal.error, ioExit(journal.status, journal.error));
  }
  try {
    const committer = createJournalCommitter({
      writer: journal.value.writer,
      connection: opened.value,
      relative_path: journal.value.relative_path,
      now: () => Date.now()
    });
    const handler = createWriteApplyHandler({
      connection: opened.value,
      blob_store: BlobStore.open(layout.blobs_dir),
      now: () => Date.now(),
      home: request.home,
      layout,
      root_resolver: createManagedRootResolver(opened.value),
      journal: committer
    });
    const outcome = await handler({
      request_id: newId("ipc", Date.now()),
      method: "write.apply",
      params: parsed.value as never,
      client_id: "adp:local-cli" as never,
      client_kind: "cli",
      connection_id: "local-cli",
      remaining_ms: 30_000,
      signal: new AbortController().signal
    });
    if (!outcome.ok) {
      return failure(outcome.status, outcome.error, exitCodeForFailure(outcome.status, outcome.error));
    }
    const candidate = readCandidate(opened.value, id);
    if (candidate !== null) {
      const root = candidateRoot(opened.value, candidate);
      if (root.ok) {
        const confirmation = ensureConfirmationRow(opened.value, candidate, root.value, Date.now());
        if (confirmation.ok) {
          const record = outcome.value as unknown as Record<string, JsonValue>;
          markAdopted(
            opened.value,
            confirmation.value,
            "host_native_confirmation",
            String(record["write_id"] ?? ""),
            Date.now()
          );
          approveHostRoots(opened.value, candidate.host_id, Date.now());
        }
      }
    }
    return success(toJsonValue({ ...outcome.value, via: "local" }));
  } finally {
    journal.value.writer.close();
    opened.value.close();
    await lock.value.release();
  }
}

export async function runSkillsDisable(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const id = request.positionals[0];
  if (id === undefined || id.length === 0) return missingOption("id");
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  try {
    const candidate = readCandidate(opened.value, id);
    if (candidate === null) {
      return failure("rejected", writeNotFound("skills_write"), EXIT_FAILED);
    }
    const root = candidateRoot(opened.value, candidate);
    if (!root.ok) return failure(root.status, root.error, exitCodeForFailure(root.status, root.error));
    let rootPath: string;
    try {
      rootPath = resolveManagedRootPath(root.value);
    } catch {
      return failure("rejected", kernelError("E_ROOT_UNAVAILABLE"), EXIT_FAILED);
    }
    const target = join(rootPath, writePathOf(candidate));
    let movedTo: string | null = null;
    if (candidate.write_mode === "managed_block") {
      // Appendix K.1: detach only the managed block; user text is preserved.
      try {
        const bytes = readFileSync(target);
        const detached = detachManagedBlock(bytes, candidate.block_selector ?? "evoplug");
        if (!detached.ok) return failure(detached.status, detached.error, exitCodeForFailure(detached.status, detached.error));
        const written = await writeFileAtomicDurable(target, new TextDecoder().decode(detached.value));
        if (!written.ok) return failure(written.status, written.error, ioExit(written.status, written.error));
      } catch (error) {
        return failure("rejected", internalError("kernel.disable_block_failed"), EXIT_FAILED, String(error));
      }
    } else {
      try {
        const disabledDir = join(rootPath, ".evoplug-disabled");
        await mkdir(disabledDir, { recursive: true });
        const destination = join(disabledDir, `${candidate.proposal_id.replace(/[^A-Za-z0-9._-]/gu, "_")}.disabled`);
        await rename(target, destination);
        movedTo = destination;
      } catch {
        // A missing file is already not loadable; keep the projection update.
      }
    }
    opened.value
      .prepare(
        "UPDATE proposals SET state = 'withdrawn', updated_at = :now WHERE proposal_id = :id AND state = 'adopted'"
      )
      .run({ id: candidate.proposal_id, now: Date.now() });
    opened.value
      .prepare(
        "UPDATE candidate_confirmation SET state = 'rejected', updated_at = :now WHERE candidate_id = :id"
      )
      .run({ id: candidate.candidate_id, now: Date.now() });
    return success(toJsonValue({ status: "disabled", id: candidate.candidate_id, moved_to: movedTo }));
  } finally {
    opened.value.close();
    await lock.value.release();
  }
}

export async function runGrantIssue(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const requestPath = stringOption(request, "request");
  const attestationPath = stringOption(request, "attestation");
  if (requestPath === null) return missingOption("request");
  if (attestationPath === null) return missingOption("attestation");
  const requestJson = await readJsonOption(requestPath);
  if (!requestJson.ok) return failure(requestJson.status, requestJson.error, EXIT_USAGE);
  const attestationJson = await readJsonOption(attestationPath);
  if (!attestationJson.ok) return failure(attestationJson.status, attestationJson.error, EXIT_USAGE);
  if (!isRecord(requestJson.value)) {
    return failure("rejected", fieldError(requestPath, "grant_issue_shape"), EXIT_USAGE);
  }
  const grantRequest = {
    ...requestJson.value,
    human_attestation: attestationJson.value
  } as unknown as GrantIssueRequest;
  const validated = validateGrantIssueRequest(grantRequest);
  if (!validated.ok) return failure(validated.status, validated.error, EXIT_USAGE);
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  try {
    const testMode = await readTestModeMarker(request.home);
    const proof = createOriginProofPort({
      withTx: createTransactionRunner(opened.value).withTx,
      clock: systemClock,
      sourceRefs: createSourceRefPort({
        connection: opened.value,
        blob_store: BlobStore.open(homeLayout(request.home).blobs_dir)
      }),
      test_mode: testMode.ok && testMode.value !== null
    });
    const subjectHash = grantIssueSubjectHash(grantRequest);
    const verdict = await proof.verifyControlPlane({
      attestation: grantRequest.human_attestation as never,
      subject_hash: subjectHash,
      purpose: "grant_issue"
    });
    if (verdict !== "verified") {
      return failure("rejected", authDenied("denied"), EXIT_CONFLICT);
    }
    const now = Date.now();
    const created = createGrant({
      request: grantRequest,
      grant_id: newId("grant", now),
      issued_at: now
    });
    if (!created.ok) return failure(created.status, created.error, ioExit(created.status, created.error));
    const grant = created.value.grant;
    opened.value
      .prepare(
        `INSERT INTO authorization_grant (
           grant_id, issued_by, human_attestation_json, subject, object_type, scope_json,
           actions_json, mode, candidate_id, candidate_hash, policy_version, issued_at,
           expires_at, revoked_at, grant_hash
         ) VALUES (
           :grant_id, :issued_by, :human_attestation_json, :subject, :object_type, :scope_json,
           :actions_json, :mode, :candidate_id, :candidate_hash, :policy_version, :issued_at,
           :expires_at, NULL, :grant_hash
         )`
      )
      .run({
        grant_id: grant.grant_id,
        issued_by: grant.issued_by,
        human_attestation_json: canonicalJsonText(toJsonValue(grant.human_attestation)),
        subject: grant.subject,
        object_type: grant.object_type,
        scope_json: canonicalJsonText(toJsonValue(grant.scope)),
        actions_json: canonicalJsonText(toJsonValue(grant.actions)),
        mode: grant.mode,
        candidate_id: grant.candidate_id,
        candidate_hash: grant.candidate_hash,
        policy_version: grant.policy_version,
        issued_at: grant.issued_at,
        expires_at: grant.expires_at,
        grant_hash: grant.grant_hash
      });
    return success(toJsonValue({ grant: toGrantPublicView(grant), via: "local" }));
  } finally {
    opened.value.close();
    await lock.value.release();
  }
}

export async function runGrantRevoke(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const grantId = request.positionals[0];
  const expectedHash = stringOption(request, "expected-hash");
  const reason = stringOption(request, "reason");
  const attestationPath = stringOption(request, "attestation");
  if (grantId === undefined || grantId.length === 0) return missingOption("grant_id");
  if (expectedHash === null) return missingOption("expected-hash");
  if (reason === null) return missingOption("reason");
  if (attestationPath === null) return missingOption("attestation");
  const attestation = await readJsonOption(attestationPath);
  if (!attestation.ok) return failure(attestation.status, attestation.error, EXIT_USAGE);
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  try {
    const revokeRequest = {
      schema_version: "rsi.grant_revoke/1",
      grant_id: grantId,
      expected_grant_hash: expectedHash,
      human_attestation: attestation.value,
      reason
    } as unknown as GrantRevokeRequest;
    const testMode = await readTestModeMarker(request.home);
    const proof = createOriginProofPort({
      withTx: createTransactionRunner(opened.value).withTx,
      clock: systemClock,
      sourceRefs: createSourceRefPort({
        connection: opened.value,
        blob_store: BlobStore.open(homeLayout(request.home).blobs_dir)
      }),
      test_mode: testMode.ok && testMode.value !== null
    });
    const verdict = await proof.verifyControlPlane({
      attestation: revokeRequest.human_attestation as never,
      subject_hash: grantRevokeSubjectHash(revokeRequest),
      purpose: "grant_revoke"
    });
    if (verdict !== "verified") {
      return failure("rejected", authDenied("denied"), EXIT_CONFLICT);
    }
    const row = opened.value
      .prepare<SqlRow>("SELECT * FROM authorization_grant WHERE grant_id = :grant_id")
      .get({ grant_id: grantId });
    if (row === undefined) {
      return failure("rejected", writeNotFound("skills_write"), EXIT_FAILED);
    }
    const existing = rowToGrant(row);
    if (existing === null) {
      return failure("rejected", kernelError("E_INTERNAL"), EXIT_FAILED);
    }
    const revoked = revokeGrant({ grant: existing, request: revokeRequest, revoked_at: Date.now() });
    if (!revoked.ok) return failure(revoked.status, revoked.error, EXIT_CONFLICT);
    opened.value
      .prepare("UPDATE authorization_grant SET revoked_at = :revoked_at WHERE grant_id = :grant_id")
      .run({ revoked_at: revoked.value.revoked_at, grant_id: revoked.value.grant_id });
    return success(toJsonValue({ grant: toGrantPublicView(revoked.value), via: "local" }));
  } finally {
    opened.value.close();
    await lock.value.release();
  }
}

export async function runGrantList(request: LocalCliRequest): Promise<LocalCliOutcome> {  const opened = openHomeDatabase(request.home);
  if (!opened.ok) return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  try {
    const objectType = stringOption(request, "object-type");
    const state = stringOption(request, "state");
    const limit = stringOption(request, "limit");
    const rows = opened.value
      .prepare<SqlRow>("SELECT * FROM authorization_grant ORDER BY issued_at DESC LIMIT :limit")
      .all({ limit: limit === null ? 100 : Number(limit) });
    const grants = rows
      .map((row) => {
        const parsed = rowToGrant(row);
        return parsed === null ? null : toGrantPublicView(parsed);
      })
      .filter((grant): grant is NonNullable<typeof grant> => grant !== null)
      .filter((grant) => objectType === null || grant.object_type === objectType)
      .filter((grant) => {
        if (state === null) return true;
        if (state === "revoked") return grant.revoked_at !== null;
        if (state === "expired") return grant.expires_at !== null && grant.expires_at <= Date.now();
        if (state === "active") return grant.revoked_at === null && (grant.expires_at === null || grant.expires_at > Date.now());
        return true;
      });
    return success(toJsonValue({ grants, via: "local" }));
  } finally {
    opened.value.close();
  }
}

function rowToGrant(row: SqlRow): AuthorizationGrant | null {
  try {
    return {
      schema_version: "rsi.authorization_grant/1",
      grant_id: String(row["grant_id"]) as never,
      issued_by: row["issued_by"] as never,
      human_attestation: JSON.parse(String(row["human_attestation_json"])) as never,
      subject: String(row["subject"]) as never,
      object_type: row["object_type"] as never,
      scope: JSON.parse(String(row["scope_json"])) as never,
      actions: JSON.parse(String(row["actions_json"])) as never,
      mode: row["mode"] as never,
      candidate_id: row["candidate_id"] === null ? null : (String(row["candidate_id"]) as never),
      candidate_hash: row["candidate_hash"] === null ? null : (String(row["candidate_hash"]) as never),
      policy_version: String(row["policy_version"]),
      issued_at: Number(row["issued_at"]),
      expires_at: row["expires_at"] === null ? null : Number(row["expires_at"]),
      revoked_at: row["revoked_at"] === null ? null : Number(row["revoked_at"]),
      grant_hash: String(row["grant_hash"]) as never
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* init                                                               */
/* ------------------------------------------------------------------ */

export async function runInit(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const testMode = flagOption(request, "test-mode");
  if (testMode) {
    const existingTestMode = await readTestModeMarker(request.home);
    if (!existingTestMode.ok) {
      return failure(existingTestMode.status, existingTestMode.error, ioExit(existingTestMode.status, existingTestMode.error));
    }
    if (existingTestMode.value === null) {
      const marker = await readInitCompleteMarker(request.home);
      if (!marker.ok) {
        return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
      }
      if (marker.value !== null) {
        return failure(
          "rejected",
          authDenied("existing_home_is_not_test_mode", "--test-mode"),
          EXIT_CONFLICT
        );
      }
      if (testModeRequiresAllowEnv(import.meta.dirname) && process.env["EVOPLUG_ALLOW_TEST_MODE"] !== "1") {
        return failure(
          "rejected",
          authDenied("EVOPLUG_ALLOW_TEST_MODE_required", "--test-mode"),
          EXIT_CONFLICT
        );
      }
    }
  }
  const migrations = migrationsLocation();
  if (migrations === null) {
    return failure("rejected", internalError("kernel.migrations_not_found"), EXIT_UNAVAILABLE);
  }
  const marker = await readInitCompleteMarker(request.home);
  if (!marker.ok) {
    return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  }
  if (marker.value !== null && marker.value.schema_major > SCHEMA_MAJOR) {
    return failure("rejected", kernelError("E_SCHEMA_MAJOR_UNSUPPORTED", {
      details: { kind: "version", expected: String(SCHEMA_MAJOR), actual: String(marker.value.schema_major) }
    }), EXIT_UNAVAILABLE);
  }
  if (marker.value !== null && marker.value.schema_major < SCHEMA_MAJOR) {
    return failure(
      "rejected",
      oldHomeError(String(SCHEMA_MAJOR), String(marker.value.schema_major)),
      EXIT_UNAVAILABLE
    );
  }
  const persisted = marker.value === null ? null : await readConfigFile(request.home);
  if (persisted !== null && !persisted.ok) {
    return failure(persisted.status, persisted.error, ioExit(persisted.status, persisted.error));
  }
  const config = persisted?.value ?? createDefaultConfig({ config_space: "default", product_home: request.home });
  const database = createSqliteHomeDatabasePort({
    migrations,
    app_version: PRODUCT_VERSION
  });
  const initialized = await initializeHome({
    home: request.home,
    config,
    product_version: PRODUCT_VERSION,
    schema_major: marker.value?.schema_major ?? SCHEMA_MAJOR,
    database
  });
  if (!initialized.ok) {
    return failure(initialized.status, initialized.error, ioExit(initialized.status, initialized.error));
  }
  if (testMode) {
    const created = await createTestModeMarker(request.home, Date.now());
    if (!created.ok) {
      return failure(created.status, created.error, ioExit(created.status, created.error));
    }
  }
  return success({
    status: initialized.value.status,
    config_version: initialized.value.config_version,
    config_hash: initialized.value.config_hash,
    schema_major: initialized.value.marker.schema_major,
    ...(testMode ? { test_mode: true } : {})
  });
}

/* ------------------------------------------------------------------ */
/* configure (write modes)                                            */
/* ------------------------------------------------------------------ */

function applyConfigProfile(
  connection: SqliteConnection,
  config: EvoplugConfig,
  configVersion: string,
  configHash: Hash,
  now: number
): void {
  const canonicalJson = canonicalConfigJson(config);
  const runner = createTransactionRunner(connection);
  runner.withTxSync((tx) => {
    activateConfigProfileRecord(tx, {
      config_space: config.config_space,
      config_version: configVersion,
      canonical_json: canonicalJson,
      content_hash: configHash,
      created_at: now
    });
    return undefined;
  });
}

function markerWithConfig(
  marker: InitCompleteMarker,
  configVersion: string,
  configHash: Hash,
  schemaMinor: number
): InitCompleteMarker {
  return {
    root: marker.root,
    product_version: marker.product_version,
    schema_major: marker.schema_major,
    config_version: configVersion,
    db_hash_marker: canonicalHash({
      schema_major: marker.schema_major,
      schema_minor: schemaMinor,
      config_version: configVersion,
      config_hash: configHash
    }),
    created_at: marker.created_at
  };
}

/**
 * Applies the `--credential-stdin` secret reference to the enabled backends.
 * The value is an opaque keychain/secret-store reference, never the secret
 * itself: values that look like raw credentials are rejected by the same
 * plaintext-secret rule `parseConfigText` applies to the config tree.
 */
function applyStdinSecretRef(
  config: EvoplugConfig,
  secretRef: string
): Result<EvoplugConfig, ErrorEnvelope> {
  if (secretRef.length === 0) {
    return {
      ok: false,
      status: "rejected",
      error: fieldError("--credential-stdin", "empty_secret_ref")
    };
  }
  if (findPlaintextSecret(secretRef) !== null) {
    return {
      ok: false,
      status: "rejected",
      error: fieldError("--credential-stdin", "plaintext_secret")
    };
  }
  const remoteEnabled = config.remote_inference.enabled;
  const reviewEnabled = config.review_backend.enabled;
  if (!remoteEnabled && !reviewEnabled) {
    return {
      ok: false,
      status: "rejected",
      error: fieldError("--credential-stdin", "secret_ref_target_unavailable")
    };
  }

  const updated: EvoplugConfig = {
    ...config,
    remote_inference:
      remoteEnabled && config.remote_inference.enabled
        ? { ...config.remote_inference, secret_ref: secretRef }
        : config.remote_inference,
    review_backend:
      reviewEnabled && config.review_backend.enabled
        ? { ...config.review_backend, secret_ref: secretRef }
        : config.review_backend
  };
  return parseConfigText(canonicalConfigJson(updated));
}

async function runJevProvisionWrite(
  request: LocalCliRequest,
  inputPath: string
): Promise<LocalCliOutcome> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(inputPath, "utf8"));
  } catch {
    return failure("rejected", fieldError(inputPath, "invalid_json"), EXIT_USAGE);
  }
  return runJevProvisionInput(request, parsed, inputPath);
}

/** Persists a Jev profile/capability pair; the shape is checked here, not trusted. */
async function runJevProvisionInput(
  request: LocalCliRequest,
  parsed: unknown,
  sourceLabel: string,
  extra: { readonly evidence_bytes?: Uint8Array | null; readonly warnings?: readonly string[] } = {}
): Promise<LocalCliOutcome> {
  if (!isRecord(parsed) || !isRecord(parsed["profile"]) || !isRecord(parsed["capability"])) {
    return failure("rejected", fieldError(sourceLabel, "jev_provision_schema"), EXIT_USAGE);
  }
  const profile = parsed["profile"];
  const credentialRef = profile["credential_ref"];
  if (typeof credentialRef !== "string" || credentialRef.length === 0) {
    return failure("rejected", fieldError("profile.credential_ref", "missing"), EXIT_USAGE);
  }
  const plaintextPath = findPlaintextSecret(parsed);
  if (plaintextPath !== null) {
    return failure(
      "rejected",
      fieldError(plaintextPath.replace(/^\$\./u, ""), "plaintext_secret"),
      EXIT_USAGE
    );
  }
  const marker = await readInitCompleteMarker(request.home);
  if (!marker.ok) return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  if (marker.value === null) {
    return failure(
      "rejected",
      kernelError("E_HOME_INCOMPATIBLE", {
        details: { kind: "version", expected: "initialized_home", actual: "missing_init_complete" }
      }),
      EXIT_UNAVAILABLE
    );
  }
  const expectedProfile = parsed["expected_profile_version"];
  const expectedCapability = parsed["expected_capability_version"];
  if (
    (expectedProfile !== undefined &&
      (typeof expectedProfile !== "number" || !Number.isSafeInteger(expectedProfile) || expectedProfile < 0)) ||
    (expectedCapability !== undefined &&
      (typeof expectedCapability !== "number" || !Number.isSafeInteger(expectedCapability) || expectedCapability < 0))
  ) {
    return failure("rejected", fieldError(sourceLabel, "invalid_expected_version"), EXIT_USAGE);
  }

  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  const layout = homeLayout(request.home);
  const blobs = BlobStore.open(layout.blobs_dir);
  if (extra.evidence_bytes !== null && extra.evidence_bytes !== undefined) {
    const stored = blobs.putSync(extra.evidence_bytes);
    if (!stored.ok) {
      opened.value.close();
      await lock.value.release();
      return failure(stored.status, stored.error, ioExit(stored.status, stored.error));
    }
    // The evidence must be resolvable through SourceRefPort, which requires a
    // `blob` projection row, not only the CAS file.
    opened.value
      .prepare(
        `INSERT INTO blob (
           blob_hash, byte_length, relative_path, state, verified_at, created_at,
           deleted_at, deletion_reason
         ) VALUES (
           :blob_hash, :byte_length, :relative_path, 'present', :now, :now, NULL, NULL
         )
         ON CONFLICT(blob_hash) DO UPDATE SET
           state = 'present',
           verified_at = excluded.verified_at,
           deleted_at = NULL,
           deletion_reason = NULL`
      )
      .run({
        blob_hash: stored.value.hash,
        byte_length: stored.value.byte_length,
        relative_path: stored.value.relative_path,
        now: Date.now()
      });
  }
  const journal = openLocalJournalWriter({
    connection: opened.value,
    journal_dir: layout.journal_dir
  });
  if (!journal.ok) {
    opened.value.close();
    await lock.value.release();
    return failure(journal.status, journal.error, ioExit(journal.status, journal.error));
  }
  try {
    const writer = createDefaultEvidenceWriter({
      connection: opened.value,
      writer: journal.value.writer,
      relative_path: journal.value.relative_path,
      blob_store: blobs,
      now: () => Date.now()
    });
    let provisioning: Awaited<ReturnType<typeof provisionJevBinding>>;
    try {
      provisioning = await provisionJevBinding(writer.writer, {
        profile: profile as unknown as JevProvisioningInput["profile"],
        capability: parsed["capability"] as unknown as JevProvisioningInput["capability"],
        now: Date.now(),
        expected_profile_version: typeof expectedProfile === "number" ? expectedProfile : null,
        expected_capability_version: typeof expectedCapability === "number" ? expectedCapability : null,
        connection: opened.value
      });
    } catch {
      return failure("rejected", fieldError(sourceLabel, "jev_provision_schema"), EXIT_USAGE);
    }
    if (!provisioning.ok) {
      return failure(provisioning.status, provisioning.error, exitCodeForFailure(provisioning.status, provisioning.error));
    }
    return success({
      status: provisioning.commit_state === "existing" ? "existing" : "created",
      profile_key: provisioning.value.profile.profile_key,
      capability_key: provisioning.value.capability.capability_key,
      validator_binding_key: provisioning.value.validator.validator_binding_key,
      acceptance: provisioning.value.profile.acceptance.status,
      ...(provisioning.value.profile.acceptance.reasons.length === 0
        ? {}
        : { acceptance_reasons: provisioning.value.profile.acceptance.reasons }),
      ...(extra.warnings === undefined || extra.warnings.length === 0
        ? {}
        : { warnings: [...extra.warnings] })
    });
  } finally {
    journal.value.writer.close();
    opened.value.close();
    await lock.value.release();
  }
}

/* ------------------------------------------------------------------ */
/* G9 user-facing configure commands                                  */
/* ------------------------------------------------------------------ */

function parseWireOption(request: LocalCliRequest): Result<JevWireOption | undefined, ErrorEnvelope> {
  const raw = stringOption(request, "wire");
  if (raw === null) return ok(undefined);
  if (raw !== "feedback_json") {
    return {
      ok: false,
      status: "rejected",
      error: fieldError("--wire", "feedback_json_only")
    };
  }
  return ok("feedback_json");
}

async function runConfigureJev(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const credentialEnv = validateCredentialEnv(stringOption(request, "credential-env"));
  if (!credentialEnv.ok) {
    return failure(credentialEnv.status, credentialEnv.error, EXIT_USAGE);
  }
  const limits = parseLimitsOptions(
    stringOption(request, "request-max-tokens"),
    stringOption(request, "question-max-tokens")
  );
  if (!limits.ok) {
    return failure(limits.status, limits.error, EXIT_USAGE);
  }
  const wire = parseWireOption(request);
  if (!wire.ok) return failure(wire.status, wire.error, EXIT_USAGE);
  const credential = process.env[credentialEnv.value];
  const input = await buildJevInputWithProbe({
    endpoint: stringOption(request, "endpoint"),
    model: stringOption(request, "model"),
    credentialEnv: credentialEnv.value,
    limits: limits.value,
    skip_probe: flagOption(request, "skip-probe"),
    ...(wire.value === undefined ? {} : { wire: wire.value }),
    ...(credential === undefined ? {} : { credential })
  });
  if (!input.ok) {
    // A path-shaped refusal is the most likely user mistake; make the two
    // supported surfaces visible instead of only naming the failing field.
    return failure(input.status, addJevRouteHint(input.error), EXIT_USAGE);
  }
  const persisted = await runJevProvisionInput(
    request,
    { profile: input.value.profile, capability: input.value.capability },
    "configure jev",
    {
      evidence_bytes: input.value.evidence_bytes,
      warnings: input.value.warnings
    }
  );
  if (!persisted.ok) return persisted;
  const endpoint = stringOption(request, "endpoint");
  const model = stringOption(request, "model");
  if (endpoint === null || model === null) return persisted;
  const selfCheck = await runJevSelfCheck({
    endpoint,
    model,
    credential: credential ?? null,
    ...(wire.value === undefined ? {} : { wire: wire.value })
  });
  return success({
    ...(persisted.value as Record<string, unknown>),
    self_check: selfCheck
  } as unknown as JsonValue);
}

function parseGenerationPricing(
  request: LocalCliRequest
): Result<ReviewBackendPricing | null, ErrorEnvelope> {
  const free = flagOption(request, "pricing-free");
  const file = stringOption(request, "pricing-file");
  if (free && file !== null) {
    return { ok: false, status: "rejected", error: fieldError("--pricing", "choose_one_source") };
  }
  if (free) {
    return {
      ok: true,
      status: "ok",
      value: {
        status: "known",
        input_micros_per_million: 0,
        output_micros_per_million: 0,
        fixed_micros: 0
      }
    };
  }
  if (file === null) {
    return { ok: true, status: "ok", value: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return { ok: false, status: "rejected", error: fieldError("--pricing-file", "unreadable_json") };
  }
  if (!isRecord(parsed)) {
    return { ok: false, status: "rejected", error: fieldError("--pricing-file", "must_be_object") };
  }
  const input = parsed["input_micros_per_million"];
  const output = parsed["output_micros_per_million"];
  const fixed = parsed["fixed_micros"];
  if (
    !Number.isSafeInteger(input) || Number(input) < 0 ||
    !Number.isSafeInteger(output) || Number(output) < 0 ||
    !Number.isSafeInteger(fixed) || Number(fixed) < 0
  ) {
    return {
      ok: false,
      status: "rejected",
      error: fieldError("--pricing-file", "non_negative_safe_integer")
    };
  }
  return {
    ok: true,
    status: "ok",
    value: {
      status: "known",
      input_micros_per_million: Number(input),
      output_micros_per_million: Number(output),
      fixed_micros: Number(fixed)
    }
  };
}

async function runConfigureGeneration(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const host = stringOption(request, "host");
  if (host === null || host.length === 0) {
    return missingOption("host");
  }
  if (attachDefaults(host) === null) {
    return failure(
      "rejected",
      fieldError("--host", "unknown_host"),
      EXIT_USAGE
    );
  }
  const credentialEnvRaw = stringOption(request, "credential-env");
  const credentialEnv = credentialEnvRaw === null
    ? null
    : validateCredentialEnv(credentialEnvRaw);
  if (credentialEnv !== null && !credentialEnv.ok) {
    return failure(credentialEnv.status, credentialEnv.error, EXIT_USAGE);
  }
  const credentialEnvValue = credentialEnv === null ? null : credentialEnv.value;
  const pricing = parseGenerationPricing(request);
  if (!pricing.ok) {
    return failure("rejected", pricing.error, EXIT_USAGE);
  }
  const layout = homeLayout(request.home);
  const marker = await readInitCompleteMarker(request.home);
  if (!marker.ok) return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  if (marker.value === null) {
    return failure(
      "rejected",
      kernelError("E_HOME_INCOMPATIBLE", {
        details: { kind: "version", expected: "initialized_home", actual: "missing_init_complete" }
      }),
      EXIT_UNAVAILABLE
    );
  }
  const current = await readConfigFile(request.home);
  if (!current.ok) {
    return failure(current.status, current.error, ioExit(current.status, current.error));
  }
  const model = stringOption(request, "model");
  const policy = resolveGenerationEgressPolicy({
    host_id: host,
    model,
    provider_endpoint: stringOption(request, "provider-endpoint"),
    project_exclusions: current.value.projects.excluded_project_ids,
    env: process.env,
    read_file: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    }
  });
  if (!policy.ok) {
    return failure(policy.status, policy.error, EXIT_USAGE);
  }
  const nextPricing =
    pricing.value ??
    (current.value.review_backend.enabled ? current.value.review_backend.pricing : undefined);
  const next = parseConfigText(canonicalConfigJson({
    ...current.value,
    egress_policy_version: policy.value.policy.policy_version,
    review_backend: {
      enabled: true,
      backend_id: host,
      secret_ref: credentialEnvValue === null ? null : `env:${credentialEnvValue}`,
      ...(model === null ? {} : { model }),
      ...(nextPricing === undefined ? {} : { pricing: nextPricing })
    }
  }));
  if (!next.ok) {
    return failure(next.status, next.error, exitCodeForFailure(next.status, next.error));
  }
  const committed = await commitConfigWrite(request, current.value, next.value, layout, marker.value);
  if (committed.status !== "ok") return committed;
  try {
    const opened = openHomeDatabase(request.home);
    if (!opened.ok) return failure(opened.status, opened.error, EXIT_DEGRADED);
    try {
      const activated = activateStandingEgressPolicy(opened.value, policy.value, Date.now());
      if (!activated.ok) {
        return failure(activated.status, activated.error, EXIT_DEGRADED);
      }
    } finally {
      opened.value.close();
    }
  } catch {
    return failure("rejected", internalError("kernel.configure_egress_policy_failed"), EXIT_DEGRADED);
  }
  // Product behaviour: `configure generation` may run after attach. The
  // attach probe wrote the service profile, so refresh it here with the new
  // credential/model/pricing; otherwise the first review sees the old profile
  // and fails closed with `E_BUDGET pricing_unknown`.
  let refreshedProbe: JsonValue | null = null;
  try {
    const opened = openHomeDatabase(request.home);
    if (opened.ok) {
      try {
        const registration = opened.value
          .prepare<{ mode: string; config_space: string }>(
            `SELECT mode, config_space FROM adapter_registration
              WHERE host_id = :host ORDER BY updated_at DESC LIMIT 1`
          )
          .get({ host });
        if (registration !== undefined) {
          refreshedProbe = await probeGenerationAfterAttach({
            connection: opened.value,
            blobs: BlobStore.open(homeLayout(request.home).blobs_dir),
            home: request.home,
            host_id: host,
            mode: String(registration.mode),
            config_space: String(registration.config_space),
            host_env: loadHostEnvironment(request.home, host) ?? {},
            ...(credentialEnvValue === null || credentialEnvValue.length === 0 ? {} : { credential_env: credentialEnvValue }),
            ...(nextPricing === undefined ? {} : { pricing: nextPricing }),
            now: () => Date.now()
          });
        }
      } finally {
        opened.value.close();
      }
    }
  } catch {
    refreshedProbe = null;
  }
  const base = committed.value as Record<string, unknown>;
  return success({
    ...base,
    ...(refreshedProbe === null ? {} : { generation_probe: refreshedProbe }),
    // Appendix I.5: without --model the host CLI runs with the model the
    // current host session already uses; the backend passes no model argv.
    generation_model: model ?? "host_default",
    generation_model_source: model === null ? "host_session_default" : "explicit",
    egress_policy: {
      policy_version: policy.value.policy.policy_version,
      receiver: policy.value.receiver,
      data_classes: policy.value.policy.endpoints[0]?.data_classes ?? []
    },
    ...(nextPricing === undefined ? {} : { pricing: nextPricing }),
    notice:
      "复盘时会把本宿主会话的证据交给本宿主 CLI 生成候选；接收方限定为本宿主 CLI 与其已配置的 provider，证据中的项目排除项与凭据形态文本不会进入快照。跨源路由（其他宿主或其他 provider）不在本版支持范围内。"
  } as unknown as JsonValue);
}

async function runConfigureShow(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const ready = await readInitCompleteMarker(request.home);
  if (!ready.ok) return failure(ready.status, ready.error, ioExit(ready.status, ready.error));
  if (ready.value === null) {
    return failure(
      "rejected",
      kernelError("E_HOME_INCOMPATIBLE", {
        details: { kind: "version", expected: "initialized_home", actual: "missing_init_complete" }
      }),
      EXIT_UNAVAILABLE
    );
  }
  try {
    return success(JSON.parse(await readFile(homeLayout(request.home).config_path, "utf8")) as JsonValue);
  } catch {
    return failure("rejected", kernelError("E_IO"), EXIT_DEGRADED);
  }
}

/* ------------------------------------------------------------------ */
/* setup                                                              */
/* ------------------------------------------------------------------ */

/**
 * True when a write lost the single-writer lock to a live process. Only this
 * shape carries an actionable "who holds it" diagnostic; every other conflict
 * keeps its generic category advice.
 */
function isKernelLockConflict(error: ErrorEnvelope): boolean {
  return (
    error.code === "E_CONFLICT" &&
    error.details.kind === "field" &&
    error.details.path === "kernel.lock" &&
    error.details.rule.startsWith("already_held")
  );
}

/**
 * Adds the lock holder's pid to the envelope. The human renderer keys off the
 * `already_held:pid=<n>` rule to print the stop command; the local bridge
 * cannot reach the running kernel's IPC, so this is the only place the pid is
 * observable.
 */
async function withLockHolderOutcome(
  home: string,
  outcome: LocalCliOutcome
): Promise<LocalCliOutcome> {
  if (outcome.ok || !isKernelLockConflict(outcome.error)) return outcome;
  const record = await readWriterLock(kernelLockPath(home));
  const rule = record === null ? "already_held" : `already_held:pid=${String(record.pid)}`;
  return failure(
    outcome.status,
    {
      ...outcome.error,
      stage: "setup_jev_lock",
      details: { kind: "field", path: "kernel.lock", rule }
    },
    outcome.exit_code,
    outcome.diagnostic
  );
}

/** A self-check gates the write only when it actually reached the provider. */
function jevSelfCheckSucceeded(value: JsonValue): boolean {
  return isRecord(value) && value["status"] === "ok";
}

/**
 * Handles `setup jev` while `serve` owns the writer lock. The caller may still
 * hold the stdin key in memory and has not written `secrets/jev.key` yet, so
 * only the profile, capability and probe evidence cross IPC; the request
 * carries `credential_ref`, never the key. The caller also asks the server to
 * skip its own self-check when it holds the key: the server cannot see stdin
 * and must not fall back to the previous key file at a changed endpoint.
 * Returns null when no kernel endpoint was ever published, so the caller takes
 * the lock locally as before.
 */
async function runJevProvisionViaServe(input: {
  readonly request: LocalCliRequest;
  readonly profile: JevProvisioningInput["profile"];
  readonly capability: JevProvisioningInput["capability"];
  readonly evidence_bytes: Uint8Array | null;
  readonly warnings: readonly string[];
  readonly skip_self_check: boolean;
}): Promise<LocalCliOutcome | null> {
  const endpointPath = join(input.request.home, "runtime", "endpoint.json");
  const connect = (): ReturnType<typeof IpcClient.connect> =>
    IpcClient.connect({
      evoplug_home: input.request.home,
      client_id: newId("adp"),
      client_kind: "cli",
      product_version: PRODUCT_VERSION,
      connect_timeout_ms: 1000
    });
  let client = await connect();
  for (let attempt = 0; attempt < 10 && !client.ok && existsSync(endpointPath); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    client = await connect();
  }
  if (!client.ok) {
    if (existsSync(endpointPath)) {
      // The endpoint exists but no client can reach it. If a live process still
      // holds the writer lock (a wedged kernel), report that instead of a
      // generic IPC failure: it is the actionable cause.
      const holder = await readWriterLock(kernelLockPath(input.request.home));
      if (holder !== null && isProcessAlive(holder.pid)) {
        return failure(
          "conflict",
          kernelError("E_CONFLICT", {
            details: {
              kind: "field",
              path: "kernel.lock",
              rule: `already_held:pid=${String(holder.pid)}`
            }
          }),
          EXIT_CONFLICT
        );
      }
      // A stale endpoint and a dead lock holder: the local writer reclaims it.
      return null;
    }
    return null;
  }
  try {
    const result = await client.value.request(
      "jev.provision.execute",
      {
        profile: toJsonValue(input.profile),
        capability: toJsonValue(input.capability),
        evidence_bytes_base64: input.evidence_bytes === null
          ? null
          : Buffer.from(input.evidence_bytes).toString("base64"),
        warnings: [...input.warnings],
        skip_self_check: input.skip_self_check
      },
      { idempotency_key: newId("ipc"), deadline_ms: 300_000 }
    );
    if (!result.ok) {
      return failure(result.status, result.error, exitCodeForFailure(result.status, result.error));
    }
    return success(result.value);
  } finally {
    client.value.close();
  }
}

async function runSetupJev(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const endpoint = stringOption(request, "jev-endpoint");
  const model = stringOption(request, "jev-model");
  if (endpoint === null || endpoint.length === 0) return missingOption("jev-endpoint");
  if (model === null || model.length === 0) return missingOption("jev-model");
  const key = stringOption(request, "jev-key-stdin");
  const credentialEnvRaw = stringOption(request, "credential-env");
  if (key !== null && credentialEnvRaw !== null) {
    return failure(
      "rejected",
      fieldError("--jev-key-stdin", "choose_one_credential_source"),
      EXIT_USAGE
    );
  }
  if (key === null && credentialEnvRaw === null) {
    return failure(
      "rejected",
      fieldError("--jev-key-stdin", "missing_credential_source"),
      EXIT_USAGE
    );
  }
  let credentialEnv: string | null = null;
  if (credentialEnvRaw !== null) {
    const validated = validateCredentialEnv(credentialEnvRaw);
    if (!validated.ok) {
      return failure(validated.status, validated.error, EXIT_USAGE);
    }
    credentialEnv = validated.value;
  }
  const limits = parseLimitsOptions(
    stringOption(request, "request-max-tokens"),
    stringOption(request, "question-max-tokens")
  );
  if (!limits.ok) {
    return failure(limits.status, limits.error, EXIT_USAGE);
  }
  const wire = parseWireOption(request);
  if (!wire.ok) return failure(wire.status, wire.error, EXIT_USAGE);
  const credential = key ?? (credentialEnv === null ? null : (process.env[credentialEnv] ?? null));
  const input = await buildJevInputWithProbe({
    endpoint,
    model,
    // The placeholder is replaced below; it only satisfies the builder's
    // `env:` spelling before the real reference is known.
    credentialEnv: credentialEnv ?? "JEV_KEY",
    limits: limits.value,
    skip_probe: flagOption(request, "skip-probe"),
    ...(wire.value === undefined ? {} : { wire: wire.value }),
    ...(credential === null ? {} : { credential })
  });
  if (!input.ok) {
    return failure(input.status, addJevRouteHint(input.error), EXIT_USAGE);
  }
  const marker = await readInitCompleteMarker(request.home);
  if (!marker.ok) return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  if (marker.value === null) {
    return failure("rejected", kernelError("E_HOME_INCOMPATIBLE", {
      details: { kind: "version", expected: "initialized_home", actual: "missing_init_complete" }
    }), EXIT_UNAVAILABLE);
  }
  const credentialRef = key !== null ? JEV_CREDENTIAL_REF : `env:${credentialEnv ?? ""}`;
  const provisioningInput = {
    profile: { ...input.value.profile, credential_ref: credentialRef },
    capability: input.value.capability
  };

  // A stdin key stays in memory until the endpoint accepts it. Running the
  // self-check first means a rejected key never replaces secrets/jev.key and
  // never leaves a profile that points at it.
  const keySelfCheck = key === null
    ? null
    : await runJevSelfCheck({
        endpoint,
        model,
        credential: key,
        ...(wire.value === undefined ? {} : { wire: wire.value })
      });
  if (keySelfCheck !== null && !jevSelfCheckSucceeded(keySelfCheck)) {
    return success({
      status: "self_check_failed",
      credential_ref: credentialRef,
      credential_kind: "secret",
      self_check: keySelfCheck
    } as unknown as JsonValue);
  }

  const viaServe = await runJevProvisionViaServe({
    request,
    profile: provisioningInput.profile,
    capability: provisioningInput.capability,
    evidence_bytes: input.value.evidence_bytes,
    warnings: input.value.warnings,
    skip_self_check: key !== null
  });
  if (viaServe !== null) {
    if (!viaServe.ok) return viaServe;
    let selfCheck: unknown;
    if (key !== null) {
      const written = await writeJevSecret(request.home, key);
      if (!written.ok) {
        return failure(written.status, written.error, exitCodeForFailure(written.status, written.error));
      }
      // The pre-provision check above already used this exact value; the
      // server skipped its own check because it cannot see stdin.
      selfCheck = keySelfCheck;
    } else {
      const servedCheck = (viaServe.value as Record<string, unknown>)["self_check"];
      // The server resolves an env credential from its own environment; when
      // it cannot, the caller still has the value and runs the check itself.
      const servedSkipped = !isRecord(servedCheck) || servedCheck["status"] === "skipped";
      selfCheck = servedSkipped && credential !== null && credential.length > 0
        ? await runJevSelfCheck({
            endpoint,
            model,
            credential,
            ...(wire.value === undefined ? {} : { wire: wire.value })
          })
        : servedCheck;
    }
    return success({
      ...(viaServe.value as Record<string, unknown>),
      credential_ref: credentialRef,
      credential_kind: key !== null ? "secret" : "env",
      self_check: selfCheck
    } as unknown as JsonValue);
  }
  const persisted = await runJevProvisionInput(
    request,
    provisioningInput,
    "setup jev",
    {
      evidence_bytes: input.value.evidence_bytes,
      warnings: input.value.warnings
    }
  );
  if (!persisted.ok) return withLockHolderOutcome(request.home, persisted);
  if (key !== null) {
    // Provisioning has committed; only now may the new key replace the old
    // one. A provisioning failure above leaves the previous file untouched.
    const written = await writeJevSecret(request.home, key);
    if (!written.ok) {
      return failure(written.status, written.error, exitCodeForFailure(written.status, written.error));
    }
  }
  const selfCheck = keySelfCheck ?? await runJevSelfCheck({
    endpoint,
    model,
    credential,
    ...(wire.value === undefined ? {} : { wire: wire.value })
  });
  const base = persisted.value as Record<string, unknown>;
  return success({
    ...base,
    credential_ref: credentialRef,
    credential_kind: key !== null ? "secret" : "env",
    self_check: selfCheck
  } as unknown as JsonValue);
}

async function runSetup(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const target = request.positionals[0];
  if (target === undefined || target.length === 0) {
    return missingOption("host");
  }
  if (target === "jev") {
    return runSetupJev(request);
  }
  const defaults = setupDefaults(target);
  if (defaults === null) {
    return failure("rejected", fieldError("host", "unknown_host"), EXIT_USAGE);
  }
  const initialized = await runInit(request);
  if (!initialized.ok) return initialized;
  // `attach` keeps each adapter's declared default mode; the user-facing
  // `setup` entry registers a TUI host as interactive so the native
  // confirmation dialog is enabled on the first session.
  const options: Record<string, LocalCliOptionValue> = { ...request.options };
  if (typeof options["mode"] !== "string" || options["mode"].length === 0) {
    options["mode"] = defaults.mode;
  }
  const attached = await runHostAttach({ ...request, options }, "attach");
  if (!attached.ok) return attached;
  // The CLI prompts for Jev (or applies `--yes` defaults) before invoking the
  // bridge and forwards the answers as the same flags `setup jev` accepts.
  const jevRequested =
    stringOption(request, "jev-endpoint") !== null ||
    stringOption(request, "jev-model") !== null ||
    stringOption(request, "jev-key-stdin") !== null ||
    stringOption(request, "credential-env") !== null;
  let jevSetup: unknown = undefined;
  if (jevRequested && !flagOption(request, "skip-jev")) {
    const configured = await runSetupJev(request);
    if (!configured.ok) return configured;
    jevSetup = configured.value;
  }
  const jev = await readJevConfigurationState(request.home);
  const jevHint = jevStatusHint(jev);
  const base = attached.value as Record<string, unknown>;
  return success({
    ...base,
    status: "ready",
    host: target,
    init: initialized.value,
    ...(jevSetup === undefined ? {} : { jev_setup: jevSetup }),
    jev: {
      ...jev,
      ...(jevHint === undefined ? {} : { hint: jevHint })
    }
  } as unknown as JsonValue);
}

/* ------------------------------------------------------------------ */
/* features                                                           */
/* ------------------------------------------------------------------ */

export async function runFeaturesList(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const config = await readConfigFile(request.home);
  if (!config.ok) return failure(config.status, config.error, ioExit(config.status, config.error));
  const configured = config.value.features;
  const enabled = new Set<string>(configured ?? PRODUCT_DEFAULT_FEATURE_FLAGS);
  const optional = new Set<FeatureFlag>(OPTIONAL_FEATURE_FLAGS);
  return success({
    status: "ok",
    source: configured === undefined ? "product_default" : "config",
    configured: configured === undefined ? null : [...configured],
    internal_capabilities: PRODUCT_DEFAULT_FEATURE_FLAGS.map((name) => ({
      name,
      enabled: enabled.has(name)
    })),
    optional_features: FEATURE_FLAGS
      .filter((name) => optional.has(name))
      .map((name) => ({ name, enabled: enabled.has(name) }))
  } as unknown as JsonValue);
}

export async function runFeaturesSet(
  request: LocalCliRequest,
  enabled: boolean
): Promise<LocalCliOutcome> {
  const name = request.positionals[0];
  if (name === undefined || !isFeatureFlag(name)) {
    return failure("rejected", fieldError("feature", "unknown_feature"), EXIT_USAGE);
  }
  const marker = await readInitCompleteMarker(request.home);
  if (!marker.ok) return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  if (marker.value === null) {
    return failure("rejected", kernelError("E_HOME_INCOMPATIBLE", {
      details: { kind: "version", expected: "initialized_home", actual: "missing_init_complete" }
    }), EXIT_UNAVAILABLE);
  }
  const current = await readConfigFile(request.home);
  if (!current.ok) return failure(current.status, current.error, ioExit(current.status, current.error));
  const existing = current.value.features ?? PRODUCT_DEFAULT_FEATURE_FLAGS;
  const set = new Set<string>(existing);
  if (enabled) set.add(name);
  else set.delete(name);
  if (set.size === existing.length && existing.every((flag) => set.has(flag))) {
    return success({ status: "no_op", feature: name, enabled });
  }
  // Keep declared order for the closed set; retain legacy labels after it so
  // an old home never loses a name this build only ignores.
  const nextFlags = [
    ...FEATURE_FLAGS.filter((flag) => set.has(flag)),
    ...existing.filter((flag) => !isFeatureFlag(flag) && set.has(flag))
  ];
  const next = parseConfigText(canonicalConfigJson({
    ...current.value,
    features: nextFlags
  }));
  if (!next.ok) {
    return failure(next.status, next.error, exitCodeForFailure(next.status, next.error));
  }
  const layout = homeLayout(request.home);
  const committed = await commitConfigWrite(request, current.value, next.value, layout, marker.value);
  if (committed.status !== "ok") return committed;
  return success({
    ...(committed.value as Record<string, unknown>),
    feature: name,
    enabled
  } as unknown as JsonValue);
}



type JevState = Awaited<ReturnType<typeof readJevConfigurationState>>;

/** One hint per status: permission refusal wins over configuration advice. */
function jevStatusHint(state: JevState): string | undefined {
  if (state.key_status === "permissions") return state.hint;
  if (state.credential_kind === "env") return state.hint;
  if (state.status === "configured") return undefined;
  return "Jev 未配置：运行 bin/evolve setup jev --jev-endpoint <url> --jev-model <id> --jev-key-stdin，或在宿主里执行 /evoplug jev";
}

async function runJevStatus(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const state = await readJevConfigurationState(request.home);
  const hint = jevStatusHint(state);
  return success({
    ...state,
    ...(hint === undefined ? {} : { hint })
  } as unknown as JsonValue);
}

interface HostStatusEntry {
  readonly host_id: string;
  readonly config_space: string;
  readonly host_version: string | null;
  readonly supported_range: string;
  readonly version_supported: boolean | null;
  readonly hint: string | null;
}

/** Applied host registrations plus the latest runtime version observed. */
export function readHostStatuses(connection: SqliteConnection): HostStatusEntry[] {
  const registrations = connection
    .prepare<{ host_id: string; config_space: string; registration_hash: string }>(
      `SELECT host_id, config_space, registration_hash
         FROM adapter_registration
        WHERE state = 'applied'
        ORDER BY host_id ASC, config_space ASC`
    )
    .all();
  const out: HostStatusEntry[] = [];
  for (const registration of registrations) {
    const range = HOST_COMPATIBILITY[registration.host_id as HostId]?.supported_range ?? "unknown";
    let hostVersion: string | null = null;
    try {
      const row = connection
        .prepare<{ host_version: string | null }>(
          `SELECT host_version FROM host_runtime_session
            WHERE registration_hash = :registration_hash
            ORDER BY last_seen_at DESC LIMIT 1`
        )
        .get({ registration_hash: registration.registration_hash });
      hostVersion =
        row !== undefined && typeof row.host_version === "string" && row.host_version.length > 0
          ? row.host_version
          : null;
    } catch {
      hostVersion = null;
    }
    const supported = hostVersion === null
      ? null
      : isVersionInRange(hostVersion, range);
    out.push({
      host_id: registration.host_id,
      config_space: registration.config_space,
      host_version: hostVersion,
      supported_range: range,
      version_supported: supported,
      hint:
        supported === false
          ? `宿主版本 ${hostVersion ?? ""} 不在支持区间 ${range}`
          : supported === null
            ? `尚未观测到 ${registration.host_id} 的运行时会话版本`
            : null
    });
  }
  return out;
}

async function runHostsStatus(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const opened = openConfiguredConnection(createSqliteDriver(), homeLayout(request.home).db_path, {
    readOnly: true
  });
  if (!opened.ok) {
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  try {
    return success({
      schema_version: "rsi.cli_hosts/1",
      hosts: readHostStatuses(opened.value.connection)
    } as unknown as JsonValue);
  } finally {
    opened.value.connection.close();
  }
}

async function runStatusLocal(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const config = await readConfigFile(request.home);
  if (!config.ok) {
    return failure(config.status, config.error, ioExit(config.status, config.error));
  }
  const opened = openConfiguredConnection(createSqliteDriver(), homeLayout(request.home).db_path, {
    readOnly: true
  });
  if (!opened.ok) {
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  try {
    const port = createSqliteStatusPort({
      connection: opened.value.connection,
      config: config.value,
      journal_dir: homeLayout(request.home).journal_dir,
      runtime: { status: "degraded_read_only", recovery_state: "complete" }
    });
    const axes = await port.readStatus(request.options["include"] === "all"
      ? ["storage", "ipc", "budget", "outbox", "config", "capabilities", "recovery"]
      : ["storage", "ipc", "budget", "outbox", "config", "capabilities", "recovery"]);
    if (!axes.ok) {
      return failure(axes.status, axes.error, ioExit(axes.status, axes.error));
    }
    const jevState = await readJevConfigurationState(request.home);
    const jevHint = jevStatusHint(jevState);
    return success(toJsonValue({
      ...buildSystemStatus({
        axes: axes.value,
        ipc: { mode_verified: false, active_connections: 0 }
      }),
      jev: {
        ...jevState,
        ...(jevHint === undefined ? {} : { hint: jevHint })
      },
      hosts: readHostStatuses(opened.value.connection)
    }) as JsonValue);
  } finally {
    opened.value.connection.close();
  }
}

/**
 * Applies a validated config change. The caller must hold the cross-process
 * writer lock: this writes the config file, the DB config profile and the init
 * marker, and a concurrent writer would interleave them.
 */
async function applyConfigWrite(
  request: LocalCliRequest,
  current: EvoplugConfig,
  next: EvoplugConfig,
  layout: ReturnType<typeof homeLayout>,
  markerValue: InitCompleteMarker
): Promise<LocalCliOutcome> {
  const nextVersion = computeConfigVersion(next);
  const nextHash = computeConfigContentHash(next);
  const previousText = await readFile(layout.config_path, "utf8").catch((): null => null);
  const previousMarkerText = await readFile(layout.init_complete_path, "utf8").catch((): null => null);

  if (
    nextVersion === markerValue.config_version &&
    previousText !== null &&
    canonicalConfigJson(next) === previousText
  ) {
    return success({
      status: "no_op",
      config_version: nextVersion,
      config_hash: nextHash
    });
  }

  const rollback = async (): Promise<void> => {
    if (previousText !== null) {
      await writeFileAtomicDurable(layout.config_path, previousText);
    }
    if (previousMarkerText !== null) {
      await writeFileAtomicDurable(layout.init_complete_path, previousMarkerText);
    }
    const reopened = openHomeDatabase(request.home);
    if (reopened.ok) {
      try {
        applyConfigProfile(
          reopened.value,
          current,
          markerValue.config_version,
          computeConfigContentHash(current),
          Date.now()
        );
      } catch {
        // best-effort rollback only
      } finally {
        reopened.value.close();
      }
    }
  };

  try {
    const written = await writeFileAtomicDurable(layout.config_path, canonicalConfigJson(next));
    if (!written.ok) {
      await rollback();
      return failure(written.status, written.error, ioExit(written.status, written.error));
    }

    const opened = openHomeDatabase(request.home);
    if (!opened.ok) {
      await rollback();
      return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
    }
    let schemaMinor = 0;
    try {
      applyConfigProfile(opened.value, next, nextVersion, nextHash, Date.now());
      schemaMinor = Number(readSchemaMeta(opened.value).get("schema_minor") ?? 0);
    } catch (error) {
      await rollback();
      return failure(
        "rejected",
        internalError("kernel.local_cli_configure_db_failed"),
        EXIT_DEGRADED,
        error instanceof Error ? error.name : "unknown_error"
      );
    } finally {
      opened.value.close();
    }

    const nextMarker = markerWithConfig(markerValue, nextVersion, nextHash, schemaMinor);
    const markerWritten = await writeFileAtomicDurable(
      layout.init_complete_path,
      `${JSON.stringify(nextMarker)}\n`
    );
    if (!markerWritten.ok) {
      await rollback();
      return failure(markerWritten.status, markerWritten.error, ioExit(markerWritten.status, markerWritten.error));
    }
    return success({
      status: "created",
      config_version: nextVersion,
      config_hash: nextHash
    });
  } catch (error) {
    await rollback().catch(() => {});
    throw error;
  }
}

async function commitConfigWrite(
  request: LocalCliRequest,
  current: EvoplugConfig,
  next: EvoplugConfig,
  layout: ReturnType<typeof homeLayout>,
  markerValue: InitCompleteMarker
): Promise<LocalCliOutcome> {
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  try {
    return await applyConfigWrite(request, current, next, layout, markerValue);
  } finally {
    await lock.value.release();
  }
}

export async function runConfigureWrite(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const jevInputPath = stringOption(request, "jev-input");
  if (jevInputPath !== null) {
    return runJevProvisionWrite(request, jevInputPath);
  }
  const credentialOption = request.options["credential-stdin"];
  if (credentialOption === true) {
    return failure(
      "rejected",
      fieldError("--credential-stdin", "secret_ref_required"),
      EXIT_USAGE
    );
  }
  const credentialRef = typeof credentialOption === "string" ? credentialOption : null;
  const inputPath = stringOption(request, "input");
  if (inputPath === null && credentialRef === null) {
    return missingOption("input");
  }

  const layout = homeLayout(request.home);
  const marker = await readInitCompleteMarker(request.home);
  if (!marker.ok) {
    return failure(marker.status, marker.error, ioExit(marker.status, marker.error));
  }
  if (marker.value === null) {
    return failure(
      "rejected",
      kernelError("E_HOME_INCOMPATIBLE", {
        details: { kind: "version", expected: "initialized_home", actual: "missing_init_complete" }
      }),
      EXIT_UNAVAILABLE
    );
  }
  const markerValue = marker.value;
  const current = await readConfigFile(request.home);
  if (!current.ok) {
    return failure(current.status, current.error, ioExit(current.status, current.error));
  }

  let next = current.value;
  if (inputPath !== null) {
    let text: string;
    try {
      text = await readFile(inputPath, "utf8");
    } catch {
      return failure("rejected", fieldError(inputPath, "file_not_found"), EXIT_USAGE);
    }
    const parsed = parseConfigText(text);
    if (!parsed.ok) {
      return failure(parsed.status, parsed.error, exitCodeForFailure(parsed.status, parsed.error));
    }
    next = parsed.value;
  }
  if (credentialRef !== null) {
    const applied = applyStdinSecretRef(next, credentialRef);
    if (!applied.ok) {
      return failure(applied.status, applied.error, exitCodeForFailure(applied.status, applied.error));
    }
    next = applied.value;
  }
  return commitConfigWrite(request, current.value, next, layout, markerValue);
}

/* ------------------------------------------------------------------ */
/* install / uninstall (DD-FND-102)                                   */
/* ------------------------------------------------------------------ */

const INSTALL_MANIFEST_SCHEMA: "rsi.install_manifest/1" = "rsi.install_manifest/1";
const INSTALL_CURRENT_SCHEMA: "rsi.install_current/1" = "rsi.install_current/1";
const INSTALL_MANIFEST_FILE = ".rsi-install.json";
const INSTALL_CURRENT_FILE = "current.json";

type InstallEntryKind = "file" | "directory";

interface InstallEntry {
  readonly path: string;
  readonly kind: InstallEntryKind;
  readonly hash: Hash | null;
}

interface InstallManifestFile {
  readonly schema_version: "rsi.install_manifest/1";
  readonly install_id: string;
  readonly product_version: string;
  readonly schema_major: number;
  readonly install_root: string;
  readonly home_root: string;
  readonly status: "installed";
  readonly files: readonly InstallEntry[];
  readonly created_at: number;
  readonly updated_at: number;
}

interface InstallCurrentPointer {
  readonly schema_version: "rsi.install_current/1";
  readonly product_version: string;
  readonly install_root: string;
  readonly manifest_hash: Hash;
  readonly updated_at: number;
}

function installRoot(home: string): string {
  return join(home, "install");
}

function installDestination(home: string): string {
  return join(installRoot(home), PRODUCT_VERSION);
}

async function fsyncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // directory fsync is best effort on platforms that refuse to open dirs
  }
}

async function walkSource(root: string): Promise<Result<readonly InstallEntry[], ErrorEnvelope>> {
  const entries: InstallEntry[] = [];
  const visit = async (directory: string): Promise<ErrorEnvelope | null> => {
    let dirents;
    try {
      dirents = await readdir(directory, { withFileTypes: true });
    } catch {
      return kernelError("E_IO", { details: { kind: "field", path: "install_source", rule: "readdir_failed" } });
    }
    dirents.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const dirent of dirents) {
      const absolute = join(directory, dirent.name);
      const rel = relative(root, absolute).split(sep).join("/");
      if (dirent.isSymbolicLink()) {
        return kernelError("E_PATH_ESCAPE", {
          details: { kind: "field", path: rel, rule: "symlink_not_allowed" }
        });
      }
      if (dirent.isDirectory()) {
        entries.push({ path: rel, kind: "directory", hash: null });
        const nested = await visit(absolute);
        if (nested !== null) {
          return nested;
        }
        continue;
      }
      if (!dirent.isFile()) {
        return kernelError("E_INSTALL_CONFLICT", {
          details: { kind: "field", path: rel, rule: "unsupported_entry" }
        });
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(absolute);
      } catch {
        return kernelError("E_IO", { details: { kind: "field", path: rel, rule: "read_failed" } });
      }
      entries.push({ path: rel, kind: "file", hash: hashBytes(bytes) });
    }
    return null;
  };
  const failed = await visit(root);
  if (failed !== null) {
    return { ok: false, status: "rejected", error: failed };
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { ok: true, status: "ok", value: entries };
}

function entriesMatch(left: readonly InstallEntry[], right: readonly InstallEntry[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined || b === undefined) {
      return false;
    }
    if (a.path !== b.path || a.kind !== b.kind || a.hash !== b.hash) {
      return false;
    }
  }
  return true;
}

async function readInstallManifest(path: string): Promise<InstallManifestFile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed["schema_version"] !== INSTALL_MANIFEST_SCHEMA) {
    return null;
  }
  const files = parsed["files"];
  if (!Array.isArray(files)) {
    return null;
  }
  const entries: InstallEntry[] = [];
  for (const item of files) {
    if (!isRecord(item)) {
      return null;
    }
    const pathValue = item["path"];
    const kind = item["kind"];
    const hash = item["hash"];
    if (
      typeof pathValue !== "string" ||
      (kind !== "file" && kind !== "directory") ||
      (hash !== null && !(typeof hash === "string" && isHash(hash)))
    ) {
      return null;
    }
    entries.push({ path: pathValue, kind, hash: typeof hash === "string" ? hash : null });
  }
  const installId = parsed["install_id"];
  const productVersion = parsed["product_version"];
  const schemaMajor = parsed["schema_major"];
  const root = parsed["install_root"];
  const homeRoot = parsed["home_root"];
  const createdAt = parsed["created_at"];
  const updatedAt = parsed["updated_at"];
  if (
    typeof installId !== "string" ||
    typeof productVersion !== "string" ||
    typeof schemaMajor !== "number" ||
    typeof root !== "string" ||
    typeof homeRoot !== "string" ||
    typeof createdAt !== "number" ||
    typeof updatedAt !== "number"
  ) {
    return null;
  }
  return {
    schema_version: INSTALL_MANIFEST_SCHEMA,
    install_id: installId,
    product_version: productVersion,
    schema_major: schemaMajor,
    install_root: root,
    home_root: homeRoot,
    status: "installed",
    files: entries,
    created_at: createdAt,
    updated_at: updatedAt
  };
}

async function recordInstallInDatabase(
  home: string,
  manifest: InstallManifestFile
): Promise<void> {
  const marker = await readInitCompleteMarker(home);
  if (!marker.ok || marker.value === null) {
    return;
  }
  recordInstallRows(home, manifest);
}

function recordInstallRows(home: string, manifest: InstallManifestFile): void {
  const opened = openHomeDatabase(home);
  if (!opened.ok) {
    return;
  }
  try {
    const runner = createTransactionRunner(opened.value);
    runner.withTxSync((tx) => {
      const existing = tx
        .prepare<{ install_id: string }>(
          "SELECT install_id FROM install_manifest WHERE install_root = :install_root"
        )
        .get({ install_root: manifest.install_root });
      const installId = existing === undefined ? manifest.install_id : existing.install_id;
      tx.prepare(
        `INSERT INTO install_manifest
           (install_id, product_version, schema_major, install_root, home_root, status, created_at, updated_at)
         VALUES (:install_id, :product_version, :schema_major, :install_root, :home_root, 'installed', :created_at, :updated_at)
         ON CONFLICT(install_root) DO UPDATE SET
           product_version = excluded.product_version,
           schema_major = excluded.schema_major,
           status = 'installed',
           updated_at = excluded.updated_at`
      ).run({
        install_id: installId,
        product_version: manifest.product_version,
        schema_major: manifest.schema_major,
        install_root: manifest.install_root,
        home_root: manifest.home_root,
        created_at: manifest.created_at,
        updated_at: manifest.updated_at
      });
      tx.prepare("DELETE FROM install_path WHERE install_id = :install_id").run({
        install_id: installId
      });
      const insert = tx.prepare(
        `INSERT INTO install_path
           (install_id, path, kind, ownership, marker_id, installed_hash, origin_hash, state, created_at, updated_at)
         VALUES (:install_id, :path, :kind, 'managed', NULL, :installed_hash, :origin_hash, 'present', :created_at, :updated_at)`
      );
      for (const entry of manifest.files) {
        insert.run({
          install_id: installId,
          path: join(manifest.install_root, entry.path),
          kind: entry.kind,
          installed_hash: entry.hash,
          origin_hash: entry.hash,
          created_at: manifest.created_at,
          updated_at: manifest.updated_at
        });
      }
      return undefined;
    });
  } catch {
    // the file manifest stays authoritative; the index is best effort
  } finally {
    opened.value.close();
  }
}

async function destinationMatchesEntries(
  root: string,
  entries: readonly InstallEntry[]
): Promise<boolean> {
  for (const entry of entries) {
    const absolute = join(root, entry.path);
    try {
      if (entry.kind === "directory") {
        const stats = await stat(absolute);
        if (!stats.isDirectory()) {
          return false;
        }
        continue;
      }
      const bytes = await readFile(absolute);
      if (entry.hash === null || hashBytes(bytes) !== entry.hash) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export async function runInstall(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const from = stringOption(request, "from");
  if (from === null) {
    return missingOption("from");
  }
  let sourceStats;
  try {
    sourceStats = await stat(from);
  } catch {
    return failure("rejected", fieldError("--from", "directory_not_found"), EXIT_USAGE);
  }
  if (!sourceStats.isDirectory()) {
    return failure("rejected", fieldError("--from", "must_be_directory"), EXIT_USAGE);
  }
  const walked = await walkSource(from);
  if (!walked.ok) {
    return failure(walked.status, walked.error, ioExit(walked.status, walked.error));
  }

  const root = installRoot(request.home);
  const destination = installDestination(request.home);
  const currentPath = join(root, INSTALL_CURRENT_FILE);
  const existing = await readInstallManifest(join(destination, INSTALL_MANIFEST_FILE));
  if (
    existing !== null &&
    entriesMatch(existing.files, walked.value) &&
    (await destinationMatchesEntries(destination, existing.files))
  ) {
    if (flagOption(request, "dry-run")) {
      return success({
        status: "no_op",
        product_version: PRODUCT_VERSION,
        file_count: walked.value.filter((entry) => entry.kind === "file").length,
        dry_run: true
      });
    }
    await recordInstallInDatabase(request.home, existing);
    return success({
      status: "no_op",
      product_version: PRODUCT_VERSION,
      file_count: walked.value.filter((entry) => entry.kind === "file").length
    });
  }
  if (existing !== null) {
    return failure(
      "rejected",
      kernelError("E_INSTALL_CONFLICT", {
        details: { kind: "field", path: "install_root", rule: "managed_files_differ" }
      }),
      EXIT_CONFLICT
    );
  }
  let destinationEntries: readonly string[] = [];
  try {
    destinationEntries = await readdir(destination);
  } catch {
    destinationEntries = [];
  }
  if (destinationEntries.length > 0) {
    return failure(
      "rejected",
      kernelError("E_INSTALL_CONFLICT", {
        details: { kind: "field", path: "install_root", rule: "not_product_managed" }
      }),
      EXIT_CONFLICT
    );
  }

  // A dry run reports the planned install and writes nothing: no install
  // root, no staging directory, no manifest and no current pointer.
  if (flagOption(request, "dry-run")) {
    return success({
      status: "created",
      product_version: PRODUCT_VERSION,
      file_count: walked.value.filter((entry) => entry.kind === "file").length,
      dry_run: true
    });
  }

  const staging = join(root, `.staging-${String(process.pid)}-${String(Date.now())}`);
  const now = Date.now();
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await cp(from, staging, { recursive: true, force: false, errorOnExist: false });
    await chmod(staging, 0o700);
  } catch {
    await rm(staging, { recursive: true, force: true }).catch((): void => undefined);
    return failure("rejected", internalError("kernel.local_cli_install_stage_failed"), EXIT_DEGRADED);
  }

  const installed = await walkSource(staging);
  if (!installed.ok || !entriesMatch(installed.value, walked.value)) {
    await rm(staging, { recursive: true, force: true }).catch((): void => undefined);
    return failure("rejected", internalError("kernel.local_cli_install_verify_failed"), EXIT_DEGRADED);
  }

  const manifest: InstallManifestFile = {
    schema_version: INSTALL_MANIFEST_SCHEMA,
    install_id: newId("ev"),
    product_version: PRODUCT_VERSION,
    schema_major: SCHEMA_MAJOR,
    install_root: destination,
    home_root: request.home,
    status: "installed",
    files: walked.value,
    created_at: now,
    updated_at: now
  };
  const manifestWritten = await writeFileAtomicDurable(
    join(staging, INSTALL_MANIFEST_FILE),
    `${JSON.stringify(manifest)}\n`
  );
  if (!manifestWritten.ok) {
    await rm(staging, { recursive: true, force: true }).catch((): void => undefined);
    return failure(manifestWritten.status, manifestWritten.error, ioExit(manifestWritten.status, manifestWritten.error));
  }

  // The rename that publishes the staging tree is the crash window: after it
  // the install root exists but the current pointer may not. The staged tree
  // is therefore copied into `<home>/backups/install-*` first, so a crashed
  // install always leaves a restorable copy (DD-FND-102).
  const backupRoot = join(request.home, "backups");
  const backupPath = join(backupRoot, `install-${String(now)}-${manifest.install_id}`);
  try {
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await cp(staging, backupPath, { recursive: true, force: false, errorOnExist: false });
    await chmod(backupPath, 0o700);
  } catch {
    // A missing backup does not block the install; the staging tree and the
    // manifest remain the authoritative recovery sources.
  }

  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
    await fsyncDirectory(root);
  } catch {
    await rm(staging, { recursive: true, force: true }).catch((): void => undefined);
    return failure("rejected", internalError("kernel.local_cli_install_rename_failed"), EXIT_DEGRADED);
  }

  const pointer: InstallCurrentPointer = {
    schema_version: INSTALL_CURRENT_SCHEMA,
    product_version: PRODUCT_VERSION,
    install_root: destination,
    manifest_hash: hashBytes(new TextEncoder().encode(JSON.stringify(manifest))),
    updated_at: now
  };
  const pointerWritten = await writeFileAtomicDurable(
    currentPath,
    `${JSON.stringify(pointer)}\n`
  );
  if (!pointerWritten.ok) {
    return failure(pointerWritten.status, pointerWritten.error, ioExit(pointerWritten.status, pointerWritten.error));
  }

  await recordInstallInDatabase(request.home, manifest);
  return success({
    status: "created",
    product_version: PRODUCT_VERSION,
    file_count: walked.value.filter((entry) => entry.kind === "file").length
  });
}

const HOME_LAYOUT_ENTRIES: ReadonlySet<string> = new Set([
  "config.json",
  "config.json.tmp",
  "config.lock",
  "init.complete.json",
  // `init --test-mode` writes this marker at the home root; a clean purge must
  // accept it as product-owned state instead of refusing the whole home.
  "test-mode.json",
  "db",
  "journal",
  "blobs",
  "runtime",
  "quarantine",
  "backups",
  "logs",
  "install",
  // Product-owned trees created after `init`: attach registers the host
  // environment, the Jev key lives under `secrets/`, confirmation previews
  // under `previews/`, and the installation index under `host-runtime/`.
  "host-environment",
  "host-runtime",
  "secrets",
  "previews"
]);

/* ------------------------------------------------------------------ */
/* uninstall side effects                                             */
/* ------------------------------------------------------------------ */

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !processAlive(pid);
}

/**
 * Confirms that the endpoint socket is served by a live kernel. This is the
 * fallback identity proof when the writer lock has no process-start token:
 * sandboxed hosts can deny the `ps` probe, leaving the token empty even though
 * the endpoint, lock pid, boot_id and started_at agree. A recycled pid cannot
 * answer on this home's endpoint socket, so a successful `system.describe`
 * keeps the no-signal-to-a-recycled-pid guarantee.
 */
async function confirmServedByLiveKernel(input: {
  readonly home: string;
  readonly socket_path: string;
  readonly token_path: string;
}): Promise<boolean> {
  const client = await IpcClient.connect({
    evoplug_home: input.home,
    client_id: newId("adp"),
    client_kind: "cli",
    product_version: PRODUCT_VERSION,
    socket_path: input.socket_path,
    token_path: input.token_path,
    connect_timeout_ms: 1000,
    default_deadline_ms: 2000
  });
  if (!client.ok) {
    return false;
  }
  try {
    const described = await client.value.request("system.describe", {}, { deadline_ms: 2000 });
    return described.ok;
  } finally {
    client.value.close();
  }
}

/**
 * Stops the kernel recorded in `runtime/endpoint.json`.
 *
 * A pid alone is not authority to signal: the descriptor must also name a
 * socket that really is a socket directly under this home's `runtime/`
 * directory. A foreign pid, a forged endpoint or a stale descriptor is never
 * signalled; the caller decides whether the uninstall can continue.
 */
async function stopServeForUninstall(
  home: string
): Promise<{ stopped: boolean; pid: number | null; reason: string }> {
  const runtimeDir = resolve(home, "runtime");
  const endpointPath = join(runtimeDir, "endpoint.json");
  let endpointStat;
  try {
    endpointStat = await lstat(endpointPath);
  } catch {
    return { stopped: false, pid: null, reason: "not_running" };
  }
  if (!endpointStat.isFile() || endpointStat.isSymbolicLink()) {
    return { stopped: false, pid: null, reason: "endpoint_untrusted" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(endpointPath, "utf8"));
  } catch {
    return { stopped: false, pid: null, reason: "endpoint_untrusted" };
  }
  const pid = isRecord(parsed) ? parsed["pid"] : undefined;
  const bootId = isRecord(parsed) ? parsed["boot_id"] : undefined;
  const startedAt = isRecord(parsed) ? parsed["started_at"] : undefined;
  const recordedSocket = isRecord(parsed) ? parsed["socket_path"] : undefined;
  const recordedToken = isRecord(parsed) ? parsed["token_path"] : undefined;
  if (
    typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
    typeof bootId !== "string" || bootId.length === 0 ||
    typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) ||
    typeof recordedSocket !== "string" || recordedSocket.length === 0 ||
    typeof recordedToken !== "string" || recordedToken.length === 0
  ) {
    return { stopped: false, pid: null, reason: "endpoint_untrusted" };
  }
  const socketPath = resolve(runtimeDir, recordedSocket);
  const tokenPath = resolve(runtimeDir, recordedToken);
  if (!isStrictlyInside(runtimeDir, socketPath) || !isStrictlyInside(runtimeDir, tokenPath)) {
    return { stopped: false, pid, reason: "endpoint_untrusted" };
  }
  const homeReal = await realpath(home).catch((): null => null);
  const runtimeReal = await realpath(runtimeDir).catch((): null => null);
  const socketParentReal = await realpath(dirname(socketPath)).catch((): null => null);
  if (homeReal === null || runtimeReal === null || socketParentReal === null) {
    return { stopped: false, pid, reason: "endpoint_untrusted" };
  }
  const socketParentInsideRuntime =
    socketParentReal === runtimeReal || isStrictlyInside(runtimeReal, socketParentReal);
  if (!socketParentInsideRuntime || !isStrictlyInside(homeReal, runtimeReal)) {
    return { stopped: false, pid, reason: "endpoint_untrusted" };
  }
  // The endpoint is only actionable when its boot identity agrees with the
  // writer record. This prevents a recycled pid from receiving SIGTERM. When
  // the start token is unavailable (sandboxed `ps`), the live endpoint socket
  // supplies the missing proof before any signal is sent.
  const writer = await readWriterLock(kernelLockPath(home));
  const writerMatches = writer !== null &&
    writer.pid === pid && writer.boot_id === bootId &&
    writer.started_at === startedAt;
  if (writer !== null && !writerMatches) {
    return { stopped: false, pid, reason: "identity_unconfirmed" };
  }
  if (writer !== null && writer.process_start_token.length === 0) {
    const servedByLiveKernel = await confirmServedByLiveKernel({
      home,
      socket_path: socketPath,
      token_path: tokenPath
    });
    if (!servedByLiveKernel) {
      return { stopped: false, pid, reason: "identity_unconfirmed" };
    }
  }
  if (writer === null && processAlive(pid)) {
    return { stopped: false, pid, reason: "identity_unconfirmed" };
  }
  if (writer === null || !isWriterLockLive(writer)) {
    // Reuse the lock's bounded stale-record reclaim protocol. Only after the
    // matching dead writer, or a dead process with no lock record, is reclaimed
    // may its endpoint/socket be removed.
    const reclaimed = await acquireWriterLock({ home, boot_id: newId("ipc") });
    if (!reclaimed.ok) {
      return { stopped: false, pid, reason: "reclaim_failed" };
    }
    await reclaimed.value.release();
    await unlink(socketPath).catch((): void => undefined);
    await unlink(endpointPath).catch((): void => undefined);
    return { stopped: false, pid, reason: "reclaimed" };
  }
  let socketStat;
  let tokenStat;
  try {
    socketStat = await lstat(socketPath);
    tokenStat = await lstat(tokenPath);
  } catch {
    return { stopped: false, pid, reason: "endpoint_untrusted" };
  }
  if (!socketStat.isSocket() || socketStat.isSymbolicLink() || !tokenStat.isFile() || tokenStat.isSymbolicLink()) {
    return { stopped: false, pid, reason: "endpoint_untrusted" };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { stopped: false, pid, reason: "signal_failed" };
  }
  const exited = await waitForExit(pid, 5_000);
  return { stopped: exited, pid, reason: exited ? "stopped" : "timeout" };
}

/**
 * A stop that timed out or whose signal could not be delivered leaves a live
 * writer behind. Every later uninstall step is destructive, so the caller must
 * abort before detach, manifest removal or purge.
 */
function serveStopIsBlocking(reason: string): boolean {
  return reason !== "not_running" && reason !== "reclaimed" && reason !== "already_exited" && reason !== "stopped";
}

/**
 * A read-only inventory that still reports why it could be incomplete. Callers
 * that delete files must fail closed on `error`; callers that only clean empty
 * directories may use the partial `value`.
 */
interface InventoryRead<T> {
  readonly value: T;
  readonly error: ErrorEnvelope | null;
}

function inventoryQueryError(path: string): ErrorEnvelope {
  return kernelError("E_IO", {
    details: { kind: "field", path, rule: "query_failed" }
  });
}

/** Hosts with a managed-root row, even when the runtime registration is gone. */
function managedRootHosts(home: string, filter: string | null): InventoryRead<string[]> {
  const opened = openHomeDatabase(home);
  if (!opened.ok) return { value: [], error: opened.error };
  try {
    const rows = opened.value
      .prepare<{ host_id: string }>("SELECT DISTINCT host_id FROM managed_root")
      .all();
    return {
      value: rows
        .map((row) => row.host_id)
        .filter((host) => filter === null || host === filter),
      error: null
    };
  } catch {
    return { value: [], error: inventoryQueryError("db.managed_root") };
  } finally {
    opened.value.close();
  }
}

interface UninstallHostTarget {
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
}

function hostsForUninstall(home: string, filter: string | null): InventoryRead<UninstallHostTarget[]> {
  const opened = openHomeDatabase(home);
  if (!opened.ok) return { value: [], error: opened.error };
  try {
    try {
      return {
        value: attachedHosts(opened.value)
          .filter((entry) => filter === null || entry.host_id === filter)
          .map((entry) => ({
            host_id: entry.host_id,
            mode: entry.mode,
            config_space: entry.config_space
          })),
        error: null
      };
    } catch {
      return { value: [], error: inventoryQueryError("db.adapter_registration") };
    }
  } finally {
    opened.value.close();
  }
}

interface AdoptedSkillFile {
  readonly path: string;
  readonly expected_hash: string;
}

/**
 * Native paths of the attach-time managed roots for the selected hosts. The
 * uninstall flow reads this before detach removes the registrations.
 */
function managedRootPaths(home: string, hosts: readonly string[]): InventoryRead<string[]> {
  const opened = openHomeDatabase(home);
  if (!opened.ok) return { value: [], error: opened.error };
  let error: ErrorEnvelope | null = null;
  try {
    const paths: string[] = [];
    for (const host of hosts) {
      try {
        const rows = opened.value
          .prepare<{ native_root_ref: string | null }>(
            `SELECT r.native_root_ref
               FROM managed_root m
               LEFT JOIN root_registration r ON r.root_id = m.root_id
              WHERE m.host_id = :host`
          )
          .all({ host });
        for (const row of rows) {
          if (typeof row.native_root_ref !== "string" || !row.native_root_ref.startsWith("file://")) {
            continue;
          }
          try {
            paths.push(fileURLToPath(new URL(row.native_root_ref)));
          } catch {
            try {
              paths.push(decodeURIComponent(row.native_root_ref.slice("file://".length)));
            } catch {
              // unreadable reference: leave the directory alone
            }
          }
        }
      } catch {
        error ??= inventoryQueryError("db.managed_root");
      }
    }
    return { value: [...new Set(paths)], error };
  } finally {
    opened.value.close();
  }
}

/** True when `candidate` is strictly below `root` (no traversal, no absolute). */
function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Adopted skill files recorded for the hosts being uninstalled.
 *
 * Ownership is exact: only `object_type = 'skill'` confirmations count, only
 * relative target paths resolved inside a `whole_file` skill root are
 * eligible, and only files still matching the adopted content hash are
 * removed. Anything else (absolute paths, `..` escapes, managed-block roots)
 * stays untouched.
 */
function adoptedSkillFiles(home: string, hosts: readonly string[]): InventoryRead<AdoptedSkillFile[]> {
  const opened = openHomeDatabase(home);
  if (!opened.ok) return { value: [], error: opened.error };
  let error: ErrorEnvelope | null = null;
  try {
    const results = new Map<string, AdoptedSkillFile>();
    for (const host of hosts) {
      const roots: string[] = [];
      try {
        const rows = opened.value
          .prepare<{ native_root_ref: string | null }>(
            `SELECT r.native_root_ref
               FROM managed_root m
               LEFT JOIN root_registration r ON r.root_id = m.root_id
              WHERE m.host_id = :host
                AND m.write_mode = 'whole_file'`
          )
          .all({ host });
        for (const row of rows) {
          const ref = row.native_root_ref;
          if (typeof ref !== "string" || !ref.startsWith("file://")) continue;
          try {
            roots.push(fileURLToPath(new URL(ref)));
          } catch {
            try {
              roots.push(decodeURIComponent(ref.slice("file://".length)));
            } catch {
              // unreadable reference: leave the directory alone
            }
          }
        }
      } catch {
        error ??= inventoryQueryError("db.managed_root");
        continue;
      }
      if (roots.length === 0) continue;
      let rows: Array<{ target_path: string; candidate_file_hash: string }> = [];
      try {
        rows = opened.value
          .prepare<{ target_path: string; candidate_file_hash: string }>(
            `SELECT cc.target_path, p.candidate_file_hash
               FROM candidate_confirmation cc
               JOIN proposals p ON p.proposal_id = cc.proposal_id
              WHERE cc.state = 'adopted'
                AND cc.object_type = 'skill'`
          )
          .all();
      } catch {
        error ??= inventoryQueryError("db.candidate_confirmation");
        rows = [];
      }
      for (const row of rows) {
        if (isAbsolute(row.target_path) || row.target_path.includes("\0")) continue;
        const resolved = roots
          .map((root) => resolve(root, row.target_path))
          .find((candidate) => roots.some((root) => isStrictlyInside(root, candidate)));
        if (resolved === undefined) continue;
        results.set(resolved, { path: resolved, expected_hash: row.candidate_file_hash });
      }
    }
    return { value: [...results.values()], error };
  } finally {
    opened.value.close();
  }
}

interface AdoptedSkillRemoval {
  readonly removed: number;
  readonly modified: number;
  readonly missing: number;
  /** Files kept because their content no longer matches the adopted hash. */
  readonly refused: readonly { readonly path: string; readonly reason: string }[];
  /** Empty skill directories removed after their evoplug files went away. */
  readonly removed_directories: readonly string[];
  /** Skill directories kept because they still contain user files. */
  readonly retained_directories: readonly { readonly path: string; readonly entries: number }[];
}

async function previewAdoptedSkillFiles(
  files: readonly AdoptedSkillFile[]
): Promise<AdoptedSkillRemoval> {
  let removed = 0;
  let modified = 0;
  let missing = 0;
  const refused: Array<{ path: string; reason: string }> = [];
  for (const file of files) {
    let bytes: Buffer;
    try {
      bytes = await readFile(file.path);
    } catch {
      missing += 1;
      continue;
    }
    if (hashBytes(bytes) === file.expected_hash) removed += 1;
    else {
      modified += 1;
      refused.push({ path: file.path, reason: "content_hash_mismatch" });
    }
  }
  return {
    removed,
    modified,
    missing,
    refused,
    removed_directories: [],
    retained_directories: []
  };
}

async function removeAdoptedSkillFiles(
  files: readonly AdoptedSkillFile[],
  roots: readonly string[]
): Promise<AdoptedSkillRemoval> {
  let removed = 0;
  let modified = 0;
  let missing = 0;
  const refused: Array<{ path: string; reason: string }> = [];
  const seen = new Set<string>();
  const touchedDirectories = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    touchedDirectories.add(dirname(file.path));
    let bytes: Buffer;
    try {
      bytes = await readFile(file.path);
    } catch {
      missing += 1;
      continue;
    }
    if (hashBytes(bytes) !== file.expected_hash) {
      modified += 1;
      refused.push({ path: file.path, reason: "content_hash_mismatch" });
      continue;
    }
    try {
      await unlink(file.path);
      removed += 1;
    } catch {
      modified += 1;
      refused.push({ path: file.path, reason: "unlink_failed" });
    }
  }
  // A skill is one directory. Once only evoplug-written files remain, the
  // empty directory (and empty nested directories) belongs to evoplug too. Any
  // remaining user entry keeps the directory and is reported.
  const removedDirectories: string[] = [];
  const retainedDirectories: Array<{ path: string; entries: number }> = [];
  const sorted = [...touchedDirectories].sort((left, right) => right.length - left.length);
  for (const directory of sorted) {
    let current = directory;
    for (;;) {
      let entries: string[];
      try {
        entries = await readdir(current);
      } catch {
        break;
      }
      if (entries.length > 0) {
        if (current === directory) {
          retainedDirectories.push({ path: current, entries: entries.length });
        }
        break;
      }
      try {
        await rmdir(current);
        removedDirectories.push(current);
      } catch {
        break;
      }
      const parent = dirname(current);
      if (!roots.some((root) => parent === root || parent.startsWith(`${root}${sep}`))) {
        break;
      }
      current = parent;
    }
  }
  // A disabled skill parked in `<root>/.evoplug-disabled/` leaves an empty
  // stash directory once the file is gone; no host reads it.
  for (const root of roots) {
    const stash = join(root, ".evoplug-disabled");
    try {
      if ((await readdir(stash)).length === 0) {
        await rmdir(stash);
        removedDirectories.push(stash);
      }
    } catch {
      // absent, not a directory, or still holding another disabled object
    }
  }
  return {
    removed,
    modified,
    missing,
    refused,
    removed_directories: removedDirectories,
    retained_directories: retainedDirectories
  };
}

/**
 * Removes empty managed skill roots left after detach. A root with any entry
 * is kept and reported; the evoplug-created parent (`.../skills/evoplug`) is
 * removed only when it is itself empty.
 */
async function cleanupEmptySkillRoots(
  roots: readonly string[]
): Promise<{
  removed: string[];
  retained: Array<{ path: string; entries: number }>;
  failed: Array<{ path: string; reason: string }>;
}> {
  const removed: string[] = [];
  const retained: Array<{ path: string; entries: number }> = [];
  const failed: Array<{ path: string; reason: string }> = [];
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root);
    } catch {
      // The skill-file pass may already have removed the root. The parent
      // `skills/evoplug` still belongs to evoplug and may be empty now.
      const parent = dirname(root);
      if (basename(parent) === "evoplug") {
        try {
          if ((await readdir(parent)).length === 0) {
            await rmdir(parent);
            removed.push(parent);
          }
        } catch {
          // Parent already gone or not removable.
        }
      }
      continue;
    }
    if (entries.length > 0) {
      retained.push({ path: root, entries: entries.length });
      continue;
    }
    try {
      await rmdir(root);
      removed.push(root);
    } catch {
      failed.push({ path: root, reason: "rmdir_failed" });
      continue;
    }
    const parent = dirname(root);
    if (basename(parent) !== "evoplug") continue;
    try {
      if ((await readdir(parent)).length === 0) {
        await rmdir(parent);
        removed.push(parent);
      }
    } catch {
      // Parent already gone or not removable; the empty root is still removed.
    }
  }
  return { removed, retained, failed };
}

/**
 * What a purge would delete. `ready` is the only state that allows the
 * recursive removal; every other state is decided before side effects run so
 * a refused purge never stops serve or detaches a host first.
 */
type PurgeInspection =
  | { readonly kind: "missing" }
  | { readonly kind: "symlink" }
  | { readonly kind: "not_directory" }
  | { readonly kind: "not_product_home" }
  | { readonly kind: "unknown_entry"; readonly entry: string }
  | { readonly kind: "ready" };

const PRODUCT_INIT_MARKER = "init.complete.json";

function errorCodeOf(error: unknown): string | null {
  return isRecord(error) && typeof error["code"] === "string" ? error["code"] : null;
}

async function inspectPurgeHome(home: string): Promise<PurgeInspection> {
  let info;
  try {
    info = await lstat(home);
  } catch (error) {
    return errorCodeOf(error) === "ENOENT" ? { kind: "missing" } : { kind: "not_product_home" };
  }
  if (info.isSymbolicLink()) return { kind: "symlink" };
  if (!info.isDirectory()) return { kind: "not_directory" };
  let entries;
  try {
    entries = await readdir(home, { withFileTypes: true });
  } catch {
    return { kind: "not_product_home" };
  }
  for (const entry of entries) {
    if (!HOME_LAYOUT_ENTRIES.has(entry.name)) {
      return { kind: "unknown_entry", entry: entry.name };
    }
  }
  // A recursive purge needs proof that this tree is a real initialized product
  // home. Top-level `db/` or `logs/` directories can be recreated by anything;
  // only the completion marker written by `init` is the product's own proof.
  const markerPath = join(home, PRODUCT_INIT_MARKER);
  let markerStat;
  try {
    markerStat = await lstat(markerPath);
  } catch {
    return { kind: "not_product_home" };
  }
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    return { kind: "not_product_home" };
  }
  const marker = await readInitCompleteMarker(home);
  if (!marker.ok || marker.value === null) {
    return { kind: "not_product_home" };
  }
  return { kind: "ready" };
}

function purgeRefusal(inspection: PurgeInspection): ErrorEnvelope | null {
  switch (inspection.kind) {
    case "missing":
    case "ready":
      return null;
    case "symlink":
      return kernelError("E_UNINSTALL_NONMANAGED", {
        details: { kind: "field", path: "home", rule: "home_is_symlink" }
      });
    case "not_directory":
      return kernelError("E_UNINSTALL_NONMANAGED", {
        details: { kind: "field", path: "home", rule: "home_not_directory" }
      });
    case "not_product_home":
      return kernelError("E_UNINSTALL_NONMANAGED", {
        details: { kind: "field", path: "home", rule: "not_a_product_home" }
      });
    case "unknown_entry":
      return kernelError("E_UNINSTALL_NONMANAGED", {
        details: { kind: "field", path: inspection.entry, rule: "non_managed_entry" }
      });
  }
}

/** Removes an inspected product home; a second call is a no-op, not an error. */
async function purgeHome(
  home: string,
  inspection: PurgeInspection
): Promise<Result<{ readonly purged: boolean }, ErrorEnvelope>> {
  const refused = purgeRefusal(inspection);
  if (refused !== null) {
    return { ok: false, status: "conflict", error: refused };
  }
  if (inspection.kind === "missing") {
    return { ok: true, status: "ok", value: { purged: false } };
  }
  try {
    await rm(home, { recursive: true, force: true });
  } catch {
    // A concurrent purge that won the race leaves the desired end state.
    if (!existsSync(home)) return { ok: true, status: "ok", value: { purged: true } };
    return {
      ok: false,
      status: "rejected",
      error: kernelError("E_IO", { details: { kind: "field", path: "home", rule: "purge_failed" } })
    };
  }
  return { ok: true, status: "ok", value: { purged: true } };
}

async function recordUninstallInDatabase(
  home: string,
  manifest: InstallManifestFile,
  states: ReadonlyMap<string, "removed" | "modified_by_user" | "missing">
): Promise<void> {
  const marker = await readInitCompleteMarker(home);
  if (!marker.ok || marker.value === null) {
    return;
  }
  const opened = openHomeDatabase(home);
  if (!opened.ok) {
    return;
  }
  try {
    const runner = createTransactionRunner(opened.value);
    const now = Date.now();
    runner.withTxSync((tx) => {
      tx.prepare(
        `UPDATE install_manifest
            SET status = 'uninstalled', updated_at = :now
          WHERE install_root = :install_root`
      ).run({ now, install_root: manifest.install_root });
      const update = tx.prepare(
        `UPDATE install_path
            SET state = :state, updated_at = :now
          WHERE install_id = (
                  SELECT install_id FROM install_manifest WHERE install_root = :install_root
                )
            AND path = :path`
      );
      for (const [path, state] of states) {
        update.run({ state, now, install_root: manifest.install_root, path });
      }
      return undefined;
    });
  } catch {
    // the file manifest stays authoritative; the index is best effort
  } finally {
    opened.value.close();
  }
}

/**
 * Rejects an install manifest whose root or entries could make uninstall
 * delete something outside `<home>/install`: a forged `install_root`, a
 * `..` entry, or a manifest recorded for another home.
 *
 * The lexical check is not enough by itself: `<home>/install/<version>` can be
 * a symlink to a directory outside the home. The real filesystem paths are
 * therefore checked too, and each existing entry must resolve inside the real
 * install root. Returns the first problem as a stable rule string, or null
 * when the record is contained.
 */
async function installManifestProblem(
  manifest: InstallManifestFile,
  home: string
): Promise<string | null> {
  if (resolve(manifest.home_root) !== resolve(home)) {
    return "home_root_mismatch";
  }
  const base = resolve(join(home, "install"));
  const installRoot = resolve(manifest.install_root);
  if (dirname(installRoot) !== base) {
    return "install_root_outside_install_dir";
  }
  for (const entry of manifest.files) {
    if (isAbsolute(entry.path) || entry.path.includes("\0")) {
      return "entry_not_relative";
    }
    const absolute = resolve(installRoot, entry.path);
    if (!isStrictlyInside(installRoot, absolute)) {
      return "entry_escapes_install_root";
    }
  }

  const homeReal = await realpath(home).catch((): null => null);
  if (homeReal === null) {
    return "home_unresolved";
  }
  const baseReal = await realpath(base).catch((): null => null);
  if (baseReal === null) {
    // No install directory exists, so uninstall deletes nothing below it.
    return null;
  }
  if (!isStrictlyInside(homeReal, baseReal)) {
    return "install_dir_escapes_home";
  }
  let rootInfo;
  try {
    rootInfo = await lstat(installRoot);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return null;
    return "install_root_unreadable";
  }
  if (rootInfo.isSymbolicLink()) {
    return "install_root_is_symlink";
  }
  if (!rootInfo.isDirectory()) {
    return "install_root_not_directory";
  }
  const installRootReal = await realpath(installRoot).catch((): null => null);
  if (installRootReal === null) {
    return "install_root_unresolved";
  }
  if (
    !isStrictlyInside(baseReal, installRootReal) ||
    !isStrictlyInside(homeReal, installRootReal)
  ) {
    return "install_root_escapes_home";
  }
  for (const entry of manifest.files) {
    const absolute = resolve(installRoot, entry.path);
    let entryInfo;
    try {
      entryInfo = await lstat(absolute);
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT") continue;
      return "entry_unreadable";
    }
    if (entryInfo.isSymbolicLink()) {
      // A symlink that resolves outside would make the hash read (and any
      // later path-based deletion) cross the install boundary.
      const entryReal = await realpath(absolute).catch((): null => null);
      if (entryReal !== null && !isStrictlyInside(installRootReal, entryReal)) {
        return "entry_escapes_install_root";
      }
      continue;
    }
    const entryReal = await realpath(absolute).catch((): null => null);
    if (entryReal === null) {
      return "entry_unreadable";
    }
    if (!isStrictlyInside(installRootReal, entryReal)) {
      return "entry_escapes_install_root";
    }
  }
  return null;
}

/**
 * Finds and validates the installation record before any side effect. The
 * same three locations as before are searched (fixed destination, the
 * `current` pointer, then direct children), but a file that exists and does
 * not parse, or parses to a record outside this home, stops the uninstall.
 */
async function resolveUninstallManifest(
  home: string,
  root: string,
  currentPath: string
): Promise<Result<InstallManifestFile | null, ErrorEnvelope>> {
  const candidates: string[] = [
    join(installDestination(home), INSTALL_MANIFEST_FILE)
  ];
  try {
    const pointer: unknown = JSON.parse(await readFile(currentPath, "utf8"));
    if (isRecord(pointer) && typeof pointer["install_root"] === "string") {
      candidates.push(join(pointer["install_root"], INSTALL_MANIFEST_FILE));
    }
  } catch {
    // no current pointer: the destination and child scan still apply
  }
  try {
    const children = await readdir(root, { withFileTypes: true });
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith(".staging-")) continue;
      candidates.push(join(root, child.name, INSTALL_MANIFEST_FILE));
    }
  } catch {
    // no install root yet
  }
  for (const path of candidates) {
    const manifest = await readInstallManifest(path);
    if (manifest === null) {
      if (existsSync(path)) {
        return {
          ok: false,
          status: "conflict",
          error: kernelError("E_UNINSTALL_NONMANAGED", {
            details: { kind: "field", path: "install_manifest", rule: "malformed_manifest" }
          })
        };
      }
      continue;
    }
    const problem = await installManifestProblem(manifest, home);
    if (problem !== null) {
      return {
        ok: false,
        status: "conflict",
        error: kernelError("E_UNINSTALL_NONMANAGED", {
          details: { kind: "field", path: "install_manifest", rule: problem }
        })
      };
    }
    return { ok: true, status: "ok", value: manifest };
  }
  return { ok: true, status: "ok", value: null };
}

export async function runUninstall(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const root = installRoot(request.home);
  const currentPath = join(root, INSTALL_CURRENT_FILE);
  const dryRun = flagOption(request, "dry-run");
  const purgeRequested = flagOption(request, "purge-data") || flagOption(request, "purge");
  const hostFilter = request.positionals[0] ?? null;

  // 1. Resolve and validate the installation record before touching anything:
  //    a bad record must not stop serve or detach a host first.
  const resolved = await resolveUninstallManifest(request.home, root, currentPath);
  if (!resolved.ok) {
    return failure(resolved.status, resolved.error, exitCodeForFailure(resolved.status, resolved.error));
  }
  const manifest = resolved.value;
  const removeSkills = flagOption(request, "remove-skills");
  const initMarker = await readInitCompleteMarker(request.home);
  if (!initMarker.ok) {
    return failure(initMarker.status, initMarker.error, ioExit(initMarker.status, initMarker.error));
  }
  // A source-directory install can have a valid install manifest before `init`
  // has created the product database. There are no host or skill registrations
  // to inventory in that state, so a plain uninstall can remove the install
  // record without manufacturing an empty database and treating its missing
  // domain tables as corruption. Initialized homes still fail closed below.
  const hasDatabaseLayout = existsSync(homeLayout(request.home).db_dir);
  const installOnlyHome =
    initMarker.value === null && !hasDatabaseLayout && hostFilter === null && !removeSkills;
  const skipHostInventory =
    (dryRun && hostFilter === null && !removeSkills) || installOnlyHome;

  // 2. A host positional must name a host this home knows about; otherwise it
  //    is a usage mistake, not a silent no-op. A no-host, no-skill dry run is
  //    a read-only install/purge preview and does not need host-domain tables.
  //    Real uninstall and skill previews still read both inventories and fail
  //    closed when the schema cannot be queried. The install-only exception
  //    above has no initialized product database and therefore no inventory.
  let hostTargetsRead: InventoryRead<UninstallHostTarget[]> = { value: [], error: null };
  let managedHosts: InventoryRead<string[]> = { value: [], error: null };
  if (!skipHostInventory) {
    hostTargetsRead = hostsForUninstall(request.home, hostFilter);
    managedHosts = managedRootHosts(request.home, hostFilter);
    if (hostTargetsRead.error !== null) {
      return failure("degraded", hostTargetsRead.error, EXIT_DEGRADED);
    }
    if (managedHosts.error !== null) {
      return failure("degraded", managedHosts.error, EXIT_DEGRADED);
    }
  }
  const hostTargets = hostTargetsRead.value;
  if (
    hostFilter !== null &&
    hostTargets.length === 0 &&
    managedHosts.value.length === 0
  ) {
    return failure("rejected", fieldError("host", "unknown_host"), EXIT_USAGE);
  }

  // 3. Purge preflight: containment and product-home checks happen before the
  //    side effects, so a refused purge leaves the installation intact.
  let purgeInspection: PurgeInspection = { kind: "missing" };
  if (purgeRequested) {
    purgeInspection = await inspectPurgeHome(request.home);
    const refused = purgeRefusal(purgeInspection);
    if (refused !== null) {
      return failure("conflict", refused, EXIT_CONFLICT);
    }
  }

  let skillsModified = 0;
  let sideEffects: JsonValue = toJsonValue({
    stopped_serve: "skipped",
    detached: [],
    skills: null
  });

  const skillHosts = [...new Set([
    ...hostTargets.map((target) => target.host_id),
    ...managedHosts.value
  ])];
  // 5. Skill inventory is read-only and must be complete before the first
  //    destructive step. A query that failed is reported as degraded instead
  //    of being mistaken for "nothing to remove".
  if (removeSkills && managedHosts.error !== null) {
    return failure("degraded", managedHosts.error, EXIT_DEGRADED);
  }
  const skillRootsRead = managedRootPaths(request.home, skillHosts);
  if (removeSkills && skillRootsRead.error !== null) {
    return failure("degraded", skillRootsRead.error, EXIT_DEGRADED);
  }
  const skillRoots = skillRootsRead.value;
  const skillFilesRead = removeSkills
    ? adoptedSkillFiles(request.home, skillHosts)
    : { value: [], error: null };
  if (removeSkills && skillFilesRead.error !== null) {
    return failure("degraded", skillFilesRead.error, EXIT_DEGRADED);
  }
  const skillFiles = skillFilesRead.value;

  // 6. A dry run classifies every requested cleanup, including adopted skills,
  // without stopping serve or changing the filesystem.
  if (dryRun) {
    const purgePreview = purgeRequested
      ? { would_purge: purgeInspection.kind === "ready", purge_state: purgeInspection.kind }
      : {};
    const skillPreview = removeSkills
      ? await previewAdoptedSkillFiles(skillFiles)
      : null;
    const sideEffects = toJsonValue({
      stopped_serve: "skipped",
      detached: [],
      skills: skillPreview,
      skill_roots: { removed: [], retained: [], failed: [] }
    });
    if (manifest === null) {
      const degraded = skillPreview !== null &&
        (skillPreview.modified !== 0 || skillPreview.refused.length !== 0);
      return success({
        status: degraded ? "partial" : "no_op",
        removed: 0,
        modified: 0,
        missing: 0,
        purged: false,
        dry_run: true,
        ...purgePreview,
        side_effects: sideEffects
      }, degraded ? EXIT_DEGRADED : EXIT_OK);
    }
    let removable = 0;
    let modified = 0;
    let missing = 0;
    for (const entry of manifest.files) {
      if (entry.kind === "directory") {
        removable += 1;
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(join(manifest.install_root, entry.path));
      } catch {
        missing += 1;
        continue;
      }
      if (entry.hash !== null && hashBytes(bytes) === entry.hash) removable += 1;
      else modified += 1;
    }
    const degraded = modified > 0 || (skillPreview?.modified ?? 0) > 0;
    return success(
      { status: degraded ? "partial" : "removed", removed: removable, modified, missing, purged: false, dry_run: true, ...purgePreview, side_effects: sideEffects },
      degraded ? EXIT_DEGRADED : EXIT_OK
    );
  }

  // 7. Stop the kernel before taking the local writer lock. A stop that timed
  //    out, or whose signal could not be delivered, leaves a live writer and
  //    must abort before detach, manifest removal or purge.
  const stopped = await stopServeForUninstall(request.home);
  if (serveStopIsBlocking(stopped.reason)) {
    return failure(
      "conflict",
      kernelError("E_CONFLICT", {
        details: {
          kind: "field",
          path: "runtime/endpoint.json",
          rule: `serve_stop_${stopped.reason}`
        },
        retryable: true
      }),
      EXIT_CONFLICT,
      "kernel serve did not stop; the installation record was kept for retry"
    );
  }
  // 7. Detach each attached (host, mode, config space) through the same
  //    operation `detach` uses, so ownership resolution matches the attach.
  const detached: JsonValue[] = [];
  const detachConflicts: JsonValue[] = [];
  for (const target of hostTargets) {
    const outcome = await runHostAttach({
      ...request,
      command: "detach",
      positionals: [target.host_id],
      options: {
        ...request.options,
        mode: target.mode,
        "config-space": target.config_space
      }
    }, "detach");
    const detachValue = outcome.ok && isRecord(outcome.value) ? outcome.value : null;
    const status = !outcome.ok
      ? "failed"
      : detachValue !== null && detachValue["status"] === "partial"
        ? "partial"
        : "detached";
    const report = {
      host_id: target.host_id,
      mode: target.mode,
      config_space: target.config_space,
      ok: outcome.ok,
      status,
      ...(outcome.ok ? {} : { error: outcome.error.code })
    };
    detached.push(toJsonValue(report));
    if (status !== "detached") {
      detachConflicts.push(toJsonValue(report));
    }
  }
  if (detachConflicts.length > 0) {
    // A partial detach has already left some registration or file in place.
    // Deleting the manifest, the current pointer or a purge target now would
    // erase the evidence needed to retry, so stop before every later
    // destructive step.
    return success({
      status: "partial",
      removed: 0,
      modified: 0,
      missing: 0,
      purged: false,
      detach_conflicted: true,
      conflicts: detachConflicts,
      side_effects: toJsonValue({
        stopped_serve: stopped.reason,
        detached,
        skills: null,
        skill_roots: null
      })
    }, EXIT_DEGRADED);
  }
  const skills = removeSkills
    ? await removeAdoptedSkillFiles(skillFiles, skillRoots)
    : null;
  // Detach removes the managed-root registrations; the directories it
  // created are cleaned here. Any non-empty root (a user file, an adopted
  // skill that was preserved) stays and is reported.
  const skillRootCleanup = await cleanupEmptySkillRoots(skillRoots);
  skillsModified = skills?.modified ?? 0;
  sideEffects = toJsonValue({
    stopped_serve: stopped.reason,
    detached,
    skills,
    skill_roots: skillRootCleanup
  });

  if (manifest === null) {
    // No install manifest means there are no manifest files to remove, but
    // `--remove-skills` may still have run against adopted files. A refused or
    // failed skill removal is a partial outcome, not a no-op; keep its status
    // consistent with the degraded exit code and the side effects.
    const status = skillsModified > 0 ? "partial" : "no_op";
    if (purgeRequested) {
      const purged = await purgeHome(request.home, purgeInspection);
      if (!purged.ok) {
        return success({
          status: "partial",
          removed: 0,
          modified: 0,
          purged: false,
          purge_error: purged.error.code,
          side_effects: sideEffects
        }, EXIT_DEGRADED);
      }
      return success(
        { status, removed: 0, modified: 0, purged: purged.value.purged, side_effects: sideEffects },
        skillsModified > 0 ? EXIT_DEGRADED : EXIT_OK
      );
    }
    return success(
      { status, removed: 0, modified: 0, purged: false, side_effects: sideEffects },
      skillsModified > 0 ? EXIT_DEGRADED : EXIT_OK
    );
  }

  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  const activeManifest = manifest;

  let removed = 0;
  let modified = 0;
  let missing = 0;
  const directories: string[] = [];
  const states = new Map<string, "removed" | "modified_by_user" | "missing">();
  try {
    for (const entry of activeManifest.files) {
      const absolute = join(activeManifest.install_root, entry.path);
      if (entry.kind === "directory") {
        directories.push(absolute);
        states.set(absolute, "removed");
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(absolute);
      } catch {
        missing += 1;
        states.set(absolute, "missing");
        continue;
      }
      if (entry.hash !== null && hashBytes(bytes) === entry.hash) {
        await unlink(absolute).catch((): void => undefined);
        removed += 1;
        states.set(absolute, "removed");
      } else {
        modified += 1;
        states.set(absolute, "modified_by_user");
      }
    }
    directories.sort((left, right) => right.length - left.length);
    for (const directory of directories) {
      await rmdir(directory).catch((): void => undefined);
    }
    await recordUninstallInDatabase(request.home, activeManifest, states);
    await rm(join(activeManifest.install_root, INSTALL_MANIFEST_FILE), { force: true }).catch(
      (): void => undefined
    );
    await rm(currentPath, { force: true }).catch((): void => undefined);
    await rmdir(activeManifest.install_root).catch((): void => undefined);
    await rmdir(root).catch((): void => undefined);
  } finally {
    await lock.value.release();
  }

  if (purgeRequested) {
    const purged = await purgeHome(request.home, purgeInspection);
    if (!purged.ok) {
      return success({
        status: "partial",
        removed,
        modified,
        missing,
        purged: false,
        purge_error: purged.error.code,
        side_effects: sideEffects
      }, EXIT_DEGRADED);
    }
    return success(
      { status: "removed", removed, modified, purged: purged.value.purged, side_effects: sideEffects },
      skillsModified > 0 ? EXIT_DEGRADED : EXIT_OK
    );
  }

  const degraded = modified > 0 || skillsModified > 0;
  const status = degraded ? "partial" : "removed";
  return success(
    { status, removed, modified, missing, purged: false, side_effects: sideEffects },
    degraded ? EXIT_DEGRADED : EXIT_OK
  );
}

/* ------------------------------------------------------------------ */
/* serve                                                              */
/* ------------------------------------------------------------------ */

export async function runServeCommand(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const argv: string[] = ["--home", request.home];
  if (flagOption(request, "foreground")) {
    argv.push("--foreground");
  }
  const idleExitMs = stringOption(request, "idle-exit-ms");
  if (idleExitMs !== null) {
    argv.push("--idle-exit-ms", idleExitMs);
  }
  for (const name of [
    "generation-binding-key",
    "generation-executable",
    "config-reload-host",
    "config-reload-executable",
    "config-reload-workspace"
  ]) {
    const value = stringOption(request, name);
    if (value !== null) argv.push(`--${name}`, value);
  }
  const credentialEnv = stringOption(request, "jev-credential-env");
  if (credentialEnv !== null) {
    argv.push("--jev-credential-env", credentialEnv);
  }
  const credentialRef = stringOption(request, "jev-credential-ref");
  if (credentialRef !== null) {
    argv.push("--jev-credential-ref", credentialRef);
  }
  const allowedHosts = stringOption(request, "jev-allowed-hosts");
  if (allowedHosts !== null) {
    for (const host of allowedHosts.split(",").map((value) => value.trim()).filter((value) => value.length > 0)) {
      argv.push("--jev-allowed-host", host);
    }
  }
  const allowedHost = stringOption(request, "jev-allowed-host");
  if (allowedHost !== null) {
    argv.push("--jev-allowed-host", allowedHost);
  }
  const served = await runServe(argv, process.env);
  if (served.exit_code === EXIT_OK) {
    return success({ status: "stopped" });
  }
  if (served.exit_code === EXIT_CANCELLED) {
    return failure("rejected", kernelError("E_CANCELLED"), EXIT_CANCELLED);
  }
  return failure(
    "rejected",
    internalError(`kernel.serve_exit:${String(served.exit_code)}`),
    served.exit_code
  );
}

/* ------------------------------------------------------------------ */
/* export / import                                                    */
/* ------------------------------------------------------------------ */

async function runExport(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const outPath = stringOption(request, "out");
  if (outPath === null || outPath.length === 0) {
    return missingOption("out");
  }
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  try {
    // Read the config under the writer lock so the exported config bytes and
    // the database snapshot describe the same instant.
    const config = await readConfigFile(request.home);
    if (!config.ok) {
      return failure(config.status, config.error, ioExit(config.status, config.error));
    }
    const exported = await exportHomeSnapshot({
      layout: snapshotHomeLayout(request.home),
      out_path: outPath,
      driver: createSqliteDriver(),
      product_version: PRODUCT_VERSION,
      config_text: canonicalConfigJson(config.value)
    });
    if (!exported.ok) {
      return failure(exported.status, exported.error, ioExit(exported.status, exported.error));
    }
    const value = exported.value;
    return success({
      status: "created",
      out_path: value.out_path,
      schema_major: value.schema_major,
      schema_minor: value.schema_minor,
      manifest_hash: value.manifest_hash,
      database_bytes: value.database_bytes,
      journal_files: value.journal_files,
      blob_files: value.blob_files,
      byte_length: value.byte_length,
      notice: "导出包含会话原文（prompt 内容在 blob 与事件记录中）；分享前请自行检查。"
    });
  } finally {
    await lock.value.release();
  }
}

async function runImport(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const inPath = stringOption(request, "in");
  if (inPath === null || inPath.length === 0) {
    return missingOption("in");
  }
  const imported = await importHomeSnapshot({
    home: request.home,
    in_path: inPath,
    driver: createSqliteDriver(),
    product_version: PRODUCT_VERSION,
    validate_config_text: (text) => {
      const parsed = parseConfigText(text);
      return parsed.ok
        ? { ok: true, status: "ok", value: undefined }
        : { ok: false, status: parsed.status, error: parsed.error };
    }
  });
  if (!imported.ok) {
    return failure(imported.status, imported.error, ioExit(imported.status, imported.error));
  }
  const value = imported.value;
  return success({
    status: value.status,
    home: value.home,
    schema_major: value.schema_major,
    schema_minor: value.schema_minor,
    manifest_hash: value.manifest_hash,
    database_hash: value.database_hash,
    journal_files: value.journal_files,
    blob_files: value.blob_files,
    table_rows: value.table_rows,
    byte_length: value.byte_length,
    config_restored: value.config_restored
  });
}

/* ------------------------------------------------------------------ */
/* Host attach / detach                                             */
/* ------------------------------------------------------------------ */

function hostAttachStatus(error: ErrorEnvelope): FailureStatus {
  if (error.category === "authorization" || error.category === "conflict") {
    return "conflict";
  }
  if (error.category === "storage" || error.category === "deadline") {
    return "degraded";
  }
  return "rejected";
}

/**
 * A release artifact root holds either a directory-form `manifest.json` or the
 * single-file form's `<name>.runtime/manifest.json`.
 */
function isArtifactRoot(dir: string): boolean {
  return (
    existsSync(join(dir, "manifest.json")) ||
    existsSync(join(dir, "evoplug.runtime", "manifest.json"))
  );
}

/**
 * Resolves the artifact source for `attach` when `--artifact-dir` is absent
 * (DD-HOST-200.2: attach consumes a published artifact, it never builds one).
 *
 * `EVOPLUG_RUNTIME_ARTIFACT_DIR` names a directory that is either the artifact
 * root itself or a parent holding one directory per host id. Otherwise the
 * installed release layout `<install>/<version>/runtime/<host>` is used. When
 * neither exists the caller reports `artifact_source_required`.
 */
function defaultArtifactDir(home: string, host_id: string): string | undefined {
  const configured = process.env["EVOPLUG_RUNTIME_ARTIFACT_DIR"];
  if (configured !== undefined && configured.length > 0) {
    const root = resolve(configured);
    if (isArtifactRoot(root)) {
      return root;
    }
    const perHost = join(root, host_id);
    if (isArtifactRoot(perHost)) {
      return perHost;
    }
  }
  const installed = join(installDestination(home), "runtime", host_id);
  if (isArtifactRoot(installed)) {
    return installed;
  }
  return undefined;
}

/** Queue an unarmed intent; a later authenticated runtime boundary can claim it. */
async function scheduleLocalAttachProbe(input: {
  readonly connection: SqliteConnection;
  readonly blobs: BlobStore;
  readonly layout: ReturnType<typeof homeLayout>;
  readonly now: () => number;
  readonly registration_hash: Hash;
  readonly artifact_hash: Hash;
}): Promise<void> {
  const opened = openLocalJournalWriter({
    connection: input.connection,
    journal_dir: input.layout.journal_dir
  });
  if (!opened.ok) throw opened.error;
  try {
    const producer = createRuntimeProbeProducer({
      connection: input.connection,
      blobs: input.blobs,
      source_refs: createSourceRefPort({ connection: input.connection, blob_store: input.blobs }),
      state_rows: createHostStateRowAppendAdapter(createFndStateRowPort({
        connection: input.connection,
        writer: opened.value.writer,
        relative_path: opened.value.relative_path,
        blob_store: input.blobs,
        now: input.now
      })),
      binding: createProbeBindingDeclarationPort(input.connection),
      options: { enabled: true, on_attach: true },
      now: input.now
    });
    try {
      const result = await producer.schedule({
        registration_hash: input.registration_hash,
        artifact_hash: input.artifact_hash
      });
      if (!result.ok) throw result.error;
    } finally {
      await producer.drain();
    }
  } finally {
    opened.value.writer.close();
  }
}

/** `env:NAME` secret refs name the variable the host CLI reads, never a value. */
function configuredCredentialEnv(config: EvoplugConfig | undefined): string | undefined {
  const backend = config?.review_backend;
  if (backend === undefined || !backend.enabled) return undefined;
  const ref = (backend as { readonly secret_ref?: string | null }).secret_ref;
  return typeof ref === "string" && ref.startsWith("env:") ? ref.slice("env:".length) : undefined;
}

async function probeGenerationAfterAttach(input: {
  readonly connection: SqliteConnection;
  readonly blobs: BlobStore;
  readonly home: string;
  readonly host_id: string;
  readonly mode: string;
  readonly config_space: string;
  /**
   * Attach-registered host environment (appendix J.5). The probe never falls
   * back to the kernel process environment.
   */
  readonly host_env: Readonly<Record<string, string>>;
  readonly credential_env?: string;
  readonly pricing?: {
    readonly status: "known";
    readonly input_micros_per_million: number;
    readonly output_micros_per_million: number;
    readonly fixed_micros: number;
  };
  readonly now: () => number;
}): Promise<JsonValue | null> {
  const registry = createPackagedGenerationRegistry();
  const entry = registry.list?.().find((candidate) => candidate.spec.host_id === input.host_id) ?? null;
  if (entry === null) return null;
  const probeEnv = withHostCredentials(entry.spec, input.host_env, input.credential_env, process.env);
  const executable = resolveGenerationExecutable(entry.spec, undefined, probeEnv);
  if (executable === null) {
    return toJsonValue({ status: "blocked", reason: "generation_executable_not_found", backend_id: entry.spec.backend_id });
  }
  const detected = readHostVersion(input.host_id as never, probeEnv);
  if (detected.host_version === null) {
    return toJsonValue({ status: "blocked", reason: "host_version_unavailable", backend_id: entry.spec.backend_id });
  }
  const probed = await runGenerationProbe({
    home: input.home,
    connection: input.connection,
    blobs: input.blobs,
    spec: entry.spec,
    ...(entry.glue_path === undefined ? {} : { glue_path: entry.glue_path }),
    backend_id: entry.spec.backend_id,
    host_id: input.host_id,
    mode: input.mode,
    config_space: input.config_space,
    executable,
    host_version: detected.host_version,
    host_env: probeEnv,
    ...(input.pricing === undefined ? {} : { pricing: input.pricing }),
    now: input.now
  });
  if (!probed.ok) {
    return toJsonValue({ status: "failed", reason: probed.error.code, backend_id: entry.spec.backend_id });
  }
  return toJsonValue({
    status: probed.value.verdict.output === "passed" ? "verified" : "failed",
    backend_id: entry.spec.backend_id,
    binding_key: probed.value.binding_key,
    create: probed.value.verdict.create,
    auth: probed.value.verdict.auth,
    output: probed.value.verdict.output,
    blocker: probed.value.verdict.blocker,
    failure: probed.value.verdict.failure,
    ...(probed.value.next_step === null ? {} : { next_step: probed.value.next_step })
  });
}

function doctorStorage(home: string): JsonValue {
  const fence = readJournalFenceInDirectory(homeLayout(home).journal_dir);
  return fence === null
    ? { journal: "ok" }
    : {
        journal: "recovery_required",
        fence: {
          frame_type: fence.frame_type,
          observed_at: fence.observed_at,
          hint: fence.hint
        }
      };
}

async function runDoctorGeneration(request: LocalCliRequest): Promise<LocalCliOutcome> {
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  try {
    const blobs = BlobStore.open(homeLayout(request.home).blobs_dir);
    const config = await readConfigFile(request.home);
    const pricing =
      config.ok && config.value.review_backend.enabled
        ? config.value.review_backend.pricing
        : undefined;
    const hosts = attachedHosts(opened.value);
    const results: JsonValue[] = [];
    for (const host of hosts) {
      const hostEnv = loadHostEnvironment(request.home, host.host_id);
      if (hostEnv === null) {
        results.push(toJsonValue({
          host_id: host.host_id,
          config_space: host.config_space,
          probe: { status: "blocked", reason: "host_env_unregistered" }
        }));
        continue;
      }
      const credentialEnv = configuredCredentialEnv(config.ok ? config.value : undefined);
      const probed = await probeGenerationAfterAttach({
        connection: opened.value,
        blobs,
        home: request.home,
        host_id: host.host_id,
        mode: host.mode,
        config_space: host.config_space,
        host_env: hostEnv,
        ...(credentialEnv === undefined ? {} : { credential_env: credentialEnv }),
        ...(pricing === undefined ? {} : { pricing }),
        now: () => Date.now()
      });
      results.push(toJsonValue({ host_id: host.host_id, config_space: host.config_space, probe: probed }));
    }
    return success(toJsonValue({
      schema_version: "rsi.cli_doctor/1",
      home: request.home,
      status: results.some((entry) => (entry as Record<string, unknown>)["probe"] !== null) ? "ok" : "warn",
      probe: "generation",
      storage: doctorStorage(request.home),
      hosts: results,
      via: "local"
    }));
  } finally {
    opened.value.close();
    await lock.value.release();
  }
}

const PROBE_CONTROL_UNCONFIRMED_DIAGNOSTIC =
  "Cannot confirm attach probe control support; check the serve version and restart it.";
const PROBE_CONTROL_PROTOCOL_DIAGNOSTIC =
  "Attach probe control response was invalid; check the serve protocol and retry.";
const PROBE_CONTROL_TRANSPORT_DIAGNOSTIC =
  "Attach probe control query failed; check the serve connection and retry.";

function probeControlFailureDiagnostic(error: ErrorEnvelope): string {
  if (error.code === "E_IPC_METHOD_UNKNOWN") {
    return PROBE_CONTROL_UNCONFIRMED_DIAGNOSTIC;
  }
  if (error.code === "E_IPC_PROTOCOL") {
    return PROBE_CONTROL_PROTOCOL_DIAGNOSTIC;
  }
  return PROBE_CONTROL_TRANSPORT_DIAGNOSTIC;
}

/**
 * Appendix I.1. When `serve` is running, this process still owns the caller's
 * host environment: it resolves the artifact targets and managed-root absolute
 * paths, then hands that exact resolution to the kernel writer over IPC.
 * Returns null when no kernel endpoint is reachable, so the caller takes the
 * local writer lock instead.
 */
async function runHostAttachViaServe(input: {
  readonly request: LocalCliRequest;
  readonly host_id: string;
  readonly command: "attach" | "detach";
  readonly mode: HostMode;
  readonly config_space: string;
  readonly target_id: string | undefined;
  readonly artifact_dir: string | undefined;
}): Promise<LocalCliOutcome | null> {
  const endpointPath = join(input.request.home, "runtime", "endpoint.json");
  let client = await IpcClient.connect({
    evoplug_home: input.request.home,
    client_id: newId("adp"),
    client_kind: "cli",
    product_version: PRODUCT_VERSION,
    connect_timeout_ms: 1000
  });
  // A busy serve can miss one connect window. Retry while its endpoint is
  // present; falling back to the local writer lock while serve owns it would
  // fail and leave the caller's roots/snapshot half-switched.
  for (let attempt = 0; attempt < 10 && !client.ok && existsSync(endpointPath); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    client = await IpcClient.connect({
      evoplug_home: input.request.home,
      client_id: newId("adp"),
      client_kind: "cli",
      product_version: PRODUCT_VERSION,
      connect_timeout_ms: 1000
    });
  }
  if (!client.ok) {
    if (existsSync(endpointPath)) {
      return failure(
        "degraded",
        makeErrorEnvelope({
          code: "E_IO",
          category: "ipc",
          message_key: "error.e_io",
          stage: "host_attach_ipc",
          retryable: true,
          side_effect: "none",
          details: { kind: "none" }
        }),
        EXIT_UNAVAILABLE
      );
    }
    return null;
  }
  try {
    const defaults = attachDefaults(input.host_id);
    if (defaults === null) return null;
    const callerConfig = await readConfigFile(input.request.home);
    const explicitSkip = input.command === "attach" && flagOption(input.request, "skip-probe");
    let skipProbe = explicitSkip;
    if (input.command === "attach") {
      if (!callerConfig.ok) {
        return failure(callerConfig.status, callerConfig.error, ioExit(callerConfig.status, callerConfig.error));
      }
      if (!shouldProbeOnAttach(callerConfig.value, explicitSkip)) {
        let control: Result<IpcResult["host.attach.probe_control"], ErrorEnvelope>;
        try {
          control = await client.value.request("host.attach.probe_control", {});
        } catch {
          return failure(
            "degraded",
            makeErrorEnvelope({
              code: "E_IO",
              category: "ipc",
              message_key: "error.e_io",
              stage: "host_attach_probe_control",
              retryable: true,
              side_effect: "none",
              details: { kind: "field", path: "request", rule: "request_exception" }
            }),
            EXIT_UNAVAILABLE,
            PROBE_CONTROL_TRANSPORT_DIAGNOSTIC
          );
        }
        if (!control.ok) {
          return failure(
            control.status,
            control.error,
            exitCodeForFailure(control.status, control.error),
            probeControlFailureDiagnostic(control.error)
          );
        }
        if (!isHostAttachProbeControl(control.value)) {
          return failure(
            "rejected",
            makeErrorEnvelope({
              code: "E_IPC_PROTOCOL",
              category: "ipc",
              message_key: "error.e_ipc_protocol",
              stage: "host_attach_probe_control",
              retryable: false,
              side_effect: "none",
              details: { kind: "none" }
            }),
            EXIT_UNAVAILABLE,
            PROBE_CONTROL_UNCONFIRMED_DIAGNOSTIC
          );
        }
        // Freeze the observed opt-out so a concurrent config write cannot
        // turn the automatic probe back on for this attach.
        skipProbe = true;
      }
    }
    const registry = createHostAdapterRegistry({
      ...(input.artifact_dir === undefined ? {} : { artifact_dir: input.artifact_dir }),
      host_env: process.env,
      ...(input.command === "detach" ? { resolve_installed_artifact: true } : {})
    });
    const resolved = await registry.resolve({
      host_id: defaults.host_id,
      mode: input.mode,
      config_space: input.config_space,
      ...(input.target_id === undefined ? {} : { target_id: input.target_id })
    });
    if (!resolved.ok) {
      return failure(resolved.status, resolved.error, exitCodeForFailure(resolved.status, resolved.error));
    }
    if (resolved.value === null) {
      return failure(
        "rejected",
        makeErrorEnvelope({
          code: "E_UNSUPPORTED",
          category: "policy",
          message_key: "error.e_unsupported",
          stage: "host_attach_registry",
          details: { kind: "field", path: "host", rule: input.host_id }
        }),
        EXIT_UNAVAILABLE
      );
    }
    const declaration = hostManagedRoots(defaults.host_id);
    const home = declaration === null ? null : declaration.host_home(process.env);
    if (declaration !== null && (home === null || !isAbsolute(home))) {
      return failure(
        "rejected",
        fieldError("host_env", "unresolved_host_home"),
        EXIT_USAGE
      );
    }
    // Appendix Q.1: the caller resolves the same declaration subset the
    // server registers, so a disabled memory/instructions root is never sent.
    const managedBlocks = callerConfig.ok &&
      callerConfig.value.features?.includes("managed_blocks") === true;
    const roots = declaration === null || home === null
      ? []
      : activeManagedDeclarations(declaration, managedBlocks).map((root) => ({
          kind: root.kind,
          absolute_path: root.base === "project_root"
            ? join(process.cwd(), root.relative_path)
            : join(home, root.relative_path)
        }));
    const callerEnv = snapshotHostEnvironment(process.env);
    const detected = readHostVersion(defaults.host_id, callerEnv);
    const supportedRange = HOST_COMPATIBILITY[defaults.host_id].supported_range;
    const result = await client.value.request(
      "host.attach.execute",
      {
        command: input.command,
        host_id: defaults.host_id,
        mode: input.mode,
        config_space: input.config_space,
        ...(input.target_id === undefined ? {} : { target_id: input.target_id }),
        resolution: toJsonValue(resolved.value),
        host_version: detected.host_version,
        supported_range: supportedRange,
        version_supported:
          detected.host_version !== null &&
          isVersionInRange(detected.host_version, supportedRange),
        roots,
        // Appendix M.1: the caller's project root decides the instructions
        // root's project id. The server never derives it from its own cwd.
        project_root: process.cwd(),
        // Appendix J.5: the server persists and only ever uses this snapshot
        // for version reads, generation probes and review generation.
        host_env: callerEnv,
        ...(skipProbe ? { skip_probe: true } : {})
      },
      // Attach runs the host's own capability/generation probe inside the
      // handler (Claude Code and Codex start a real CLI process). It is a
      // long operation; the default 60 s control deadline cut it off while
      // the probe was still running and made a healthy serve look unreachable.
      { idempotency_key: newId("ipc"), deadline_ms: 300_000 }
    );
    if (!result.ok) {
      return failure(result.status, result.error, exitCodeForFailure(result.status, result.error));
    }
    return success(result.value);
  } finally {
    client.value.close();
  }
}

interface GenerationBindingOutcome {
  readonly binding: JsonValue;
  /**
   * Undoes the binding when the attach that triggered it fails. Null when the
   * binding already existed or could not be created.
   */
  readonly rollback: (() => Promise<void>) | null;
}

/**
 * Binds the generation backend to the attached host when the user has not
 * configured one. The credential reference stays `null`: the child inherits
 * the host's own provider keys through the adapter-declared whitelist.
 *
 * A host whose provider endpoint cannot be inferred (anything other than Pi
 * and oh-my-pi) is left deferred instead of guessing a receiver.
 *
 * The caller holds the writer lock and passes its open database connection, so
 * the config file, the DB config profile and the standing egress policy move
 * as one unit under the cross-process writer lock. `rollback` restores all
 * three when the surrounding attach fails.
 */
async function autoBindGenerationAtAttach(input: {
  readonly request: LocalCliRequest;
  readonly host_id: string;
  readonly host_env: Readonly<Record<string, string>>;
  readonly connection: SqliteConnection;
}): Promise<GenerationBindingOutcome> {
  const skip = (value: JsonValue): GenerationBindingOutcome => ({ binding: value, rollback: null });
  const current = await readConfigFile(input.request.home);
  if (!current.ok) return skip(toJsonValue({ status: "skipped", reason: "config_unreadable" }));
  if (current.value.review_backend.enabled) {
    return skip(toJsonValue({
      status: current.value.review_backend.backend_id === input.host_id ? "existing" : "kept",
      backend_id: current.value.review_backend.backend_id
    }));
  }
  const policy = resolveGenerationEgressPolicy({
    host_id: input.host_id,
    model: null,
    provider_endpoint: null,
    project_exclusions: current.value.projects.excluded_project_ids,
    env: { ...process.env, ...input.host_env },
    read_file: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    }
  });
  if (!policy.ok) {
    return skip(toJsonValue({
      status: "deferred",
      reason: policy.error.details.kind === "field" ? policy.error.details.rule : policy.error.code
    }));
  }
  const next = parseConfigText(canonicalConfigJson({
    ...current.value,
    egress_policy_version: policy.value.policy.policy_version,
    review_backend: {
      enabled: true,
      backend_id: input.host_id,
      secret_ref: null
    }
  }));
  if (!next.ok) {
    return skip(toJsonValue({ status: "deferred", reason: next.error.code }));
  }
  const marker = await readInitCompleteMarker(input.request.home);
  if (!marker.ok || marker.value === null) {
    return skip(toJsonValue({ status: "deferred", reason: "home_incomplete" }));
  }
  const markerValue = marker.value;

  // Capture the prior state before the first write so a later attach failure
  // can put the file, the profile and the policy activation back.
  const layout = homeLayout(input.request.home);
  const previousText = await readFile(layout.config_path, "utf8").catch((): null => null);
  const previousMarkerText = await readFile(layout.init_complete_path, "utf8").catch((): null => null);
  const activeBefore = activeStandingEgressPolicyVersions(input.connection);

  const committed = await applyConfigWrite(
    input.request,
    current.value,
    next.value,
    layout,
    markerValue
  );
  if (committed.status !== "ok") {
    return skip(toJsonValue({ status: "deferred", reason: "config_write_failed" }));
  }
  try {
    activateStandingEgressPolicy(input.connection, policy.value, Date.now());
  } catch {
    // The binding is still usable; the standing policy is re-derived by the
    // review egress path if activation failed.
  }

  const rollback = async (): Promise<void> => {
    if (previousText !== null) {
      await writeFileAtomicDurable(layout.config_path, previousText).catch(() => {});
    }
    try {
      applyConfigProfile(
        input.connection,
        current.value,
        markerValue.config_version,
        computeConfigContentHash(current.value),
        Date.now()
      );
    } catch {
      // best-effort rollback only
    }
    if (activeBefore.ok) {
      try {
        restoreStandingEgressPolicyActivation(input.connection, activeBefore.value, Date.now());
      } catch {
        // best-effort rollback only
      }
    }
    if (previousMarkerText !== null) {
      await writeFileAtomicDurable(layout.init_complete_path, previousMarkerText).catch(() => {});
    }
  };

  return {
    binding: toJsonValue({
      status: "bound",
      backend_id: input.host_id,
      credential_ref: "cli-inherited"
    }),
    rollback
  };
}

async function runHostAttach(
  request: LocalCliRequest,
  command: "attach" | "detach"
): Promise<LocalCliOutcome> {
  const host = request.positionals[0];
  if (host === undefined || host.length === 0) {
    return missingOption("host");
  }
  const defaults = attachDefaults(host);
  if (defaults === null) {
    return failure(
      "rejected",
      makeErrorEnvelope({
        code: "E_UNSUPPORTED",
        category: "policy",
        message_key: "error.e_unsupported",
        stage: "host_attach_registry",
        details: { kind: "field", path: "host", rule: host }
      }),
      EXIT_UNAVAILABLE,
      `no packaged registration artifact for host ${host}`
    );
  }
  const configSpace = stringOption(request, "config-space") ?? defaults.config_space;
  const mode = (stringOption(request, "mode") ?? defaults.mode) as HostMode;
  const targetId = stringOption(request, "target") ?? undefined;
  const explicitArtifactDir = stringOption(request, "artifact-dir");
  const artifactDir =
    explicitArtifactDir === null
      ? defaultArtifactDir(request.home, defaults.host_id)
      : resolve(explicitArtifactDir);
  const approvalId = stringOption(request, "approval-id");
  const approvalHash = stringOption(request, "approval-hash");
  if ((approvalId === null) !== (approvalHash === null)) {
    return missingOption(approvalId === null ? "approval-id" : "approval-hash");
  }
  if (approvalId !== null && approvalHash !== null && !isHash(approvalHash)) {
    return failure(
      "rejected",
      fieldError("--approval-hash", "sha256_hash"),
      EXIT_USAGE
    );
  }
  const viaServe = await runHostAttachViaServe({
    request,
    host_id: defaults.host_id,
    command,
    mode,
    config_space: configSpace,
    target_id: targetId,
    artifact_dir: artifactDir
  });
  if (viaServe !== null) {
    return viaServe;
  }
  const lock = await acquireWriterLock({ home: request.home, boot_id: newId("ipc") });
  if (!lock.ok) {
    return failure(lock.status, lock.error, exitCodeForFailure(lock.status, lock.error));
  }
  const opened = openHomeDatabase(request.home);
  if (!opened.ok) {
    await lock.value.release();
    return failure(opened.status, opened.error, ioExit(opened.status, opened.error));
  }
  let approvalPort: ReturnType<typeof createLocalApprovalPort> | null = null;
  let generationBinding: JsonValue | null = null;
  let generationBindingRollback: (() => Promise<void>) | null = null;
  try {
    const layout = homeLayout(request.home);
    const blobs = BlobStore.open(layout.blobs_dir);
    const now = (): number => Date.now();
    // The automatic generation binding writes the config file, the config
    // profile and the standing egress policy. It belongs to this attach, so it
    // runs under the same writer lock and is rolled back if the attach fails.
    if (command === "attach") {
      try {
        const bound = await autoBindGenerationAtAttach({
          request,
          host_id: defaults.host_id,
          host_env: snapshotHostEnvironment(process.env),
          connection: opened.value
        });
        generationBinding = bound.binding;
        generationBindingRollback = bound.rollback;
      } catch {
        generationBinding = null;
      }
    }
    const failWithRollback = async (outcome: LocalCliOutcome): Promise<LocalCliOutcome> => {
      if (generationBindingRollback !== null) {
        try {
          await generationBindingRollback();
        } catch {
          // The attach failure is the primary error.
        }
        generationBindingRollback = null;
      }
      return outcome;
    };
    const config = await readConfigFile(request.home);
    if (!config.ok) {
      return await failWithRollback(
        failure(config.status, config.error, ioExit(config.status, config.error))
      );
    }
    const skipProbe = flagOption(request, "skip-probe");
    const probeAllowed = shouldProbeOnAttach(config.value, skipProbe);
    const probeOnAttach = command === "attach" && probeAllowed;
    if (command === "attach" && approvalId !== null && approvalHash !== null) {
      const created = createLocalApprovalPort({
        connection: opened.value,
        layout,
        blob_store: blobs,
        now
      });
      if (!created.ok) {
        return await failWithRollback(
          failure(created.status, created.error, exitCodeForFailure(created.status, created.error))
        );
      }
      approvalPort = created;
    }
    // Appendix J.5: capture the caller's host environment once. Every host
    // command this attach triggers (version read, generation probe) and every
    // later kernel command for this host uses this registration.
    const hostEnv = command === "attach"
      ? persistHostEnvironment({ home: request.home, host_id: defaults.host_id, env: process.env, now: now() })
      : (loadHostEnvironment(request.home, defaults.host_id) ?? {});
    const detected = readHostVersion(defaults.host_id, hostEnv);
    const supportedRange = HOST_COMPATIBILITY[defaults.host_id].supported_range;
    const versionSupported =
      detected.host_version !== null && isVersionInRange(detected.host_version, supportedRange);
    const deps: HostAttachDeps = {
      connection: opened.value,
      blobs,
      ...(probeOnAttach ? {
        probe: {
          onAttached: (attached) => scheduleLocalAttachProbe({
            connection: opened.value,
            blobs,
            layout,
            now,
            registration_hash: attached.registration_hash,
            artifact_hash: attached.artifact_hash
          })
        }
      } satisfies Pick<HostAttachDeps, "probe"> : {}),
      registry: createHostAdapterRegistry({
        ...(artifactDir === undefined ? {} : { artifact_dir: artifactDir }),
        // The bridge inherits the attach caller's registered environment;
        // host directory templates expand from that snapshot (appendix H.1).
        host_env: hostEnv,
        // Detach must resolve the managed `json_merge` entries it wrote even
        // when no build artifact directory is supplied; the installed artifact
        // root recorded during attach carries the same manifest.
        ...(command === "detach" ? { resolve_installed_artifact: true } : {})
      }),
      ...(approvalPort === null
        ? {}
        : {
            approvals: approvalPort.value.port,
            approval_request: {
              approval_id: approvalId as string,
              approval_hash: approvalHash as Hash
            }
          }),
      ...(command === "detach"
        ? {
            sessions: {
              revokeBindingSessions: (registrationHash: Hash) => {
                try {
                  return ok(
                    revokeHostRuntimeSessions({
                      connection: opened.value,
                      now: now(),
                      registration_hash: registrationHash
                    })
                  );
                } catch {
                  return err(internalError("kernel.host_detach_session_revoke"));
                }
              }
            }
          }
        : {}),
      now,
      home_root: request.home,
      product_version: PRODUCT_VERSION,
      schema_major: SCHEMA_MAJOR,
      host_version: detected.host_version,
      supported_range: supportedRange,
      version_supported: versionSupported
    };
    const operation = command === "attach" ? attachHost(deps) : detachHost(deps);
    const result = await operation({
      host_id: defaults.host_id,
      mode,
      config_space: configSpace,
      ...(targetId === undefined ? {} : { target_id: targetId })
    });
    if (!result.ok) {
      const status = hostAttachStatus(result.error);
      return await failWithRollback(
        failure(status, result.error, exitCodeForFailure(status, result.error))
      );
    }
    // A partial detach still has live artifacts or a registration to keep.
    // Revoking managed roots or clearing the host environment here would
    // erase the very records the retry needs.
    const detachPartial = command === "detach" &&
      (result.value as { status?: string }).status === "partial";
    let openCodeTui: JsonValue | null = null;
    if (defaults.host_id === "opencode") {
      if (command === "attach") {
        if (shouldMirrorOpenCodePluginDir(detected.host_version)) {
          mirrorOpenCodePluginDir(configSpace, hostEnv);
        }
        // Appendix O.1: the server plugin has no UI. Install the TUI companion
        // and register it in tui.json; without it the confirmation capability
        // stays unknown and adoption is impossible, which attach must report.
        const installed = installOpenCodeTuiPlugin(configSpace, hostEnv);
        openCodeTui = toJsonValue({
          installed: installed.ok,
          ...(installed.path === undefined ? {} : { path: installed.path }),
          ...(installed.reason === undefined ? {} : { reason: installed.reason })
        });
      } else if (!detachPartial) {
        removeOpenCodePluginMirror(configSpace, hostEnv);
        removeOpenCodeTuiPlugin(configSpace, hostEnv);
      }
    }
    let managedRootsJson: JsonValue;
    if (command === "attach") {
      const registered = registerManagedRoots({
        connection: opened.value,
        host_id: defaults.host_id,
        mode,
        config_space: configSpace,
        adapter_id: (result.value as unknown as { adapter_id: never }).adapter_id,
        host_env: hostEnv,
        project_root: process.cwd(),
        // Appendix Q.1: skills only unless `managed_blocks` is enabled.
        managed_blocks: config.value.features?.includes("managed_blocks") === true,
        now: Date.now()
      });
      if (!registered.ok) {
        return await failWithRollback(
          failure(registered.status, registered.error, exitCodeForFailure(registered.status, registered.error))
        );
      }
      managedRootsJson = toJsonValue(registered.value.map((root) => ({
        root_id: root.root_id,
        kind: root.kind,
        state: root.state
      })));
    } else {
      managedRootsJson = toJsonValue(
        detachPartial
          ? { revoked: 0, skipped: "detach_partial" }
          : { revoked: revokeManagedRootsForHost(opened.value, defaults.host_id, configSpace, Date.now()) }
      );
      if (!detachPartial) {
        clearHostEnvironment(request.home, defaults.host_id);
      }
    }
    const attachCredentialEnv = configuredCredentialEnv(config.value);
    const generationProbe = command === "attach" && probeAllowed && versionSupported
      ? await probeGenerationAfterAttach({
          connection: opened.value,
          blobs,
          home: request.home,
          host_id: defaults.host_id,
          mode,
          config_space: configSpace,
          host_env: hostEnv,
          ...(attachCredentialEnv === undefined ? {} : { credential_env: attachCredentialEnv }),
          ...(config.value.review_backend.enabled && config.value.review_backend.pricing !== undefined
            ? { pricing: config.value.review_backend.pricing }
            : {}),
          now: () => Date.now()
        })
      : null;
    return success(
      toJsonValue({
        ...result.value,
        ...(openCodeTui === null ? {} : { opencode_tui: openCodeTui }),
        ...(generationBinding === null ? {} : { generation_binding: generationBinding }),
        managed_roots: managedRootsJson,
        ...(generationProbe === null ? {} : { generation_probe: generationProbe })
      }),
      result.value.status === "partial" ? EXIT_DEGRADED : EXIT_OK
    );
  } catch (error) {
    if (generationBindingRollback !== null) {
      try {
        await generationBindingRollback();
      } catch {
        // The thrown error is the primary failure.
      }
    }
    throw error;
  } finally {
    approvalPort?.value.close();
    await lock.value.release();
  }
}

/* ------------------------------------------------------------------ */
/* Commands without a shipped capability                              */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Request parsing and dispatch                                       */
/* ------------------------------------------------------------------ */

function parseRequest(value: unknown): LocalCliRequest | null {
  if (!isRecord(value) || value["schema_version"] !== LOCAL_CLI_REQUEST_SCHEMA) {
    return null;
  }
  const command = value["command"];
  const home = value["home"];
  if (typeof command !== "string" || command.length === 0 || typeof home !== "string" || home.length === 0) {
    return null;
  }
  const positionalsRaw = value["positionals"];
  const positionals: string[] = [];
  if (positionalsRaw !== undefined) {
    if (!Array.isArray(positionalsRaw)) {
      return null;
    }
    for (const item of positionalsRaw) {
      if (typeof item !== "string") {
        return null;
      }
      positionals.push(item);
    }
  }
  const options: Record<string, LocalCliOptionValue> = {};
  const optionsRaw = value["options"];
  if (optionsRaw !== undefined) {
    if (!isRecord(optionsRaw)) {
      return null;
    }
    for (const [key, item] of Object.entries(optionsRaw)) {
      if (item !== true && typeof item !== "string") {
        return null;
      }
      options[key] = item;
    }
  }
  return {
    schema_version: LOCAL_CLI_REQUEST_SCHEMA,
    command,
    positionals,
    options,
    home,
    json: value["json"] === true
  };
}

export async function dispatch(request: LocalCliRequest): Promise<LocalCliOutcome> {
  switch (request.command) {
    case "init":
      return runInit(request);
    case "setup":
      return runSetup(request);
    case "setup.jev":
      return runSetupJev(request);
    case "features.list":
      return runFeaturesList(request);
    case "features.enable":
      return runFeaturesSet(request, true);
    case "features.disable":
      return runFeaturesSet(request, false);
    case "doctor":
      return runDoctorGeneration(request);
    case "configure":
      return runConfigureWrite(request);
    case "configure.jev":
      return runConfigureJev(request);
    case "configure.generation":
      return runConfigureGeneration(request);
    case "configure.show":
      return runConfigureShow(request);
    case "status.local":
      return runStatusLocal(request);
    case "jev.status":
      return runJevStatus(request);
    case "hosts.status":
      return runHostsStatus(request);
    case "install":
      return runInstall(request);
    case "uninstall":
      return runUninstall(request);
    case "serve":
      return runServeCommand(request);
    case "export":
      return runExport(request);
    case "import":
      return runImport(request);
    case "review":
      return runReview(request);
    case "skills.pending":
      return runSkillsPending(request);
    case "skills.show":
      return runSkillsShow(request);
    case "skills.ask":
      return runSkillsAsk(request);
    case "skills.diff":
      return runSkillsDiff(request);
    case "skills.revoke":
      return runSkillsRevoke(request);
    case "skills.resolve":
      return runSkillsResolve(request);
    case "skills.adopt":
      return runSkillsAdopt(request);
    case "skills.disable":
      return runSkillsDisable(request);
    case "grant.issue":
      return runGrantIssue(request);
    case "grant.revoke":
      return runGrantRevoke(request);
    case "grant.list":
      return runGrantList(request);
    case "test.confirm":
      return runTestConfirm(request);
    case "attach":
      return runHostAttach(request, "attach");
    case "detach":
      return runHostAttach(request, "detach");
    default:
      return failure(
        "rejected",
        internalError(`kernel.local_cli_unknown_command:${request.command}`),
        EXIT_USAGE
      );
  }
}

async function readStdin(): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of process.stdin) {
    if (typeof chunk === "string") {
      chunks.push(chunk);
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk).toString("utf8"));
    }
  }
  return chunks.join("");
}

async function main(): Promise<void> {
  const inline = process.argv[2];
  const text = inline !== undefined && inline.length > 0 ? inline : await readStdin();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const request = parseRequest(parsed);
  if (request === null) {
    const outcome = failure(
      "rejected",
      fieldError("request", "invalid_local_cli_request"),
      EXIT_USAGE
    );
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    process.exitCode = outcome.exit_code;
    return;
  }
  let outcome: LocalCliOutcome;
  try {
    outcome = await dispatch(request);
  } catch (error) {
    outcome = failure(
      "rejected",
      internalError(`kernel.local_cli_unhandled:${error instanceof Error ? error.name : "unknown"}`),
      EXIT_FAILED
    );
  }
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  process.exitCode = outcome.exit_code;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
