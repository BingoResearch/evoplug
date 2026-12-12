/**
 * Local (non-IPC) command execution (DD-FND-101).
 *
 * `doctor` and `configure --show` are read-only and can be completed from the
 * CLI boundary. Every other local command needs the storage, kernel, HOST or
 * REV packages, which `apps/cli` may not import (DD-FND-021). Those commands
 * are dispatched to `apps/kernel/dist/local-cli.js`, which owns the home
 * bootstrap, config writer, install manifest and structured capability
 * failures. The CLI only parses argv, spawns the bridge and re-wraps the
 * returned result in the `rsi.cli/1` envelope.
 */

import { spawn, } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { type ErrorDetails, type ErrorEnvelope, type JsonValue, type Result } from "@evoplug/core";
import {
  isErrorCategory,
  isErrorCode,
  isErrorSideEffect,
  isErrorStage,
  isFailureStatus,
  isHash,
  isId,
  makeErrorEnvelope,
  newId
} from "@evoplug/core";
import { IpcClient, readEndpointDescriptor, socketPathFits, socketPathLimit } from "@evoplug/ipc";
import type { ParsedCommand } from "./args.js";
import { optionFlag } from "./args.js";
import type { CliEnvironment } from "./support.js";
import {
  HOME_DIR_MODE,
  HOME_FILE_MODE,
  PRODUCT_VERSION,
  cliHomeIncompatibleError,
  cliInternalError,
  cliUnsupportedCommandError,
  ensureInitialized,
  homePaths,
  resolveCliHome
} from "./support.js";
import { cliFieldError } from "./errors.js";
import { CLI_STATUS_AXES } from "./ipc-commands.js";
import {
  EXIT_CANCELLED,
  EXIT_DEGRADED,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_UNAVAILABLE,
  EXIT_USAGE,
  exitCodeForFailure
} from "./exit-codes.js";
import { encodeResultValue } from "./result.js";
import { isRecord as sharedIsRecord } from "@evoplug/core";

function isRecord(value: unknown): value is Record<string, unknown> {
  return sharedIsRecord(value);
}

export interface LocalOutcome {
  readonly value: Result<JsonValue, ErrorEnvelope>;
  readonly exit_code: number;
  readonly diagnostic?: string;
}

type CheckStatus = "ok" | "warn" | "fail";

interface DoctorCheck {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

interface DoctorReport {
  readonly schema_version: "rsi.cli_doctor/1";
  readonly home: string;
  readonly status: CheckStatus;
  readonly checks: readonly DoctorCheck[];
}

type PathKind = "missing" | "file" | "directory" | "socket" | "symlink" | "other";

interface PathProbe {
  readonly kind: PathKind;
  readonly mode: number;
}

async function probePath(path: string): Promise<PathProbe> {
  try {
    const stats = await lstat(path);
    const mode = stats.mode & 0o777;
    if (stats.isSymbolicLink()) {
      return { kind: "symlink", mode };
    }
    if (stats.isDirectory()) {
      return { kind: "directory", mode };
    }
    if (stats.isSocket()) {
      return { kind: "socket", mode };
    }
    if (stats.isFile()) {
      return { kind: "file", mode };
    }
    return { kind: "other", mode };
  } catch {
    return { kind: "missing", mode: 0 };
  }
}

function failure(error: ErrorEnvelope, exitCode: number, diagnostic?: string): LocalOutcome {
  const base: LocalOutcome = {
    value: { ok: false, status: "rejected", error },
    exit_code: exitCode
  };
  return diagnostic === undefined ? base : { ...base, diagnostic };
}

function success(value: unknown): LocalOutcome {
  return {
    value: { ok: true, status: "ok", value: encodeResultValue(value) },
    exit_code: EXIT_OK
  };
}

function unsupported(handler: string): LocalOutcome {
  return {
    value: {
      ok: false,
      status: "rejected",
      error: cliUnsupportedCommandError(handler)
    },
    exit_code: EXIT_UNAVAILABLE,
    diagnostic: unsupportedMessage(handler)
  };
}

function unsupportedMessage(handler: string): string {
  switch (handler) {
    case "configure":
      return "configure is unavailable except for `evolve configure --show`, `--input FILE`, or `--jev-input FILE`: writing configuration requires the kernel local writer.";
    default:
      return "this command is not supported by the current CLI build.";
  }
}

/* ------------------------------------------------------------------ */
/* Kernel local command bridge (DD-FND-021, DD-FND-101)               */
/* ------------------------------------------------------------------ */

const LOCAL_CLI_REQUEST_SCHEMA: "rsi.local_cli_request/1" = "rsi.local_cli_request/1";
const LOCAL_CLI_RESULT_SCHEMA: "rsi.local_cli_result/1" = "rsi.local_cli_result/1";
const LOCAL_CLI_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_CREDENTIAL_REF_BYTES = 4096;
const MAX_SECRET_BYTES = 32 * 1024;

type LocalCliOptionValue = string | true;

interface LocalCliRequest {
  readonly schema_version: "rsi.local_cli_request/1";
  readonly command: string;
  readonly positionals: readonly string[];
  readonly options: Readonly<Record<string, LocalCliOptionValue>>;
  readonly home: string;
  readonly json: boolean;
}

/** Narrows the detail branches the kernel bridge can emit. */
function readErrorDetails(value: unknown): ErrorDetails | null {
  if (!isRecord(value)) {
    return null;
  }
  switch (value["kind"]) {
    case "none":
      return { kind: "none" };
    case "field": {
      const path = value["path"];
      const rule = value["rule"];
      if (typeof path === "string" && typeof rule === "string") {
        return { kind: "field", path, rule };
      }
      return null;
    }
    case "version": {
      const expected = value["expected"];
      const actual = value["actual"];
      if (typeof expected === "string" && typeof actual === "string") {
        return { kind: "version", expected, actual };
      }
      return null;
    }
    case "internal": {
      const incidentId = value["incident_id"];
      if (typeof incidentId === "string") {
        return { kind: "internal", incident_id: incidentId };
      }
      return null;
    }
    case "conflict": {
      const currentHash = value["current_hash"];
      const expectedHash = value["expected_hash"];
      if (typeof currentHash === "string" && typeof expectedHash === "string" && isHash(currentHash) && isHash(expectedHash)) {
        return { kind: "conflict", current_hash: currentHash, expected_hash: expectedHash };
      }
      return null;
    }
    case "idempotency": {
      const key = value["key"];
      const existingHash = value["existing_hash"];
      const incomingHash = value["incoming_hash"];
      if (
        typeof key === "string" &&
        typeof existingHash === "string" &&
        typeof incomingHash === "string" &&
        isHash(existingHash) &&
        isHash(incomingHash)
      ) {
        return { kind: "idempotency", key, existing_hash: existingHash, incoming_hash: incomingHash };
      }
      return null;
    }
    case "storage": {
      const operation = value["operation"];
      if (typeof operation !== "string") {
        return null;
      }
      const sqliteCode = value["sqlite_code"];
      return typeof sqliteCode === "string"
        ? { kind: "storage", operation, sqlite_code: sqliteCode }
        : { kind: "storage", operation };
    }
    default:
      return null;
  }
}

function readBridgeError(value: unknown): ErrorEnvelope | null {
  if (!isRecord(value) || value["schema_version"] !== "rsi.error/1") {
    return null;
  }
  const code = value["code"];
  const category = value["category"];
  const messageKey = value["message_key"];
  const stage = value["stage"];
  const retryable = value["retryable"];
  const sideEffect = value["side_effect"];
  const details = readErrorDetails(value["details"]);
  if (
    typeof code !== "string" ||
    !isErrorCode(code) ||
    typeof category !== "string" ||
    !isErrorCategory(category) ||
    typeof messageKey !== "string" ||
    messageKey.length === 0 ||
    typeof stage !== "string" ||
    !isErrorStage(stage) ||
    typeof retryable !== "boolean" ||
    typeof sideEffect !== "string" ||
    !isErrorSideEffect(sideEffect) ||
    details === null
  ) {
    return null;
  }
  const traceId = value["trace_id"];
  return makeErrorEnvelope({
    code,
    category,
    message_key: messageKey,
    stage,
    details,
    retryable,
    side_effect: sideEffect,
    ...(typeof traceId === "string" && isId(traceId, "ipc") ? { trace_id: traceId } : {})
  });
}

function readBridgeOutcome(value: unknown, stderr: string): LocalOutcome | null {
  if (!isRecord(value) || value["schema_version"] !== LOCAL_CLI_RESULT_SCHEMA) {
    return null;
  }
  const exitCode = value["exit_code"];
  if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) {
    return null;
  }
  if (value["ok"] === true) {
    return {
      value: { ok: true, status: "ok", value: encodeResultValue(value["value"] ?? null) },
      exit_code: exitCode
    };
  }
  if (value["ok"] !== false) {
    return null;
  }
  const status = value["status"];
  if (typeof status !== "string" || !isFailureStatus(status)) {
    return null;
  }
  const error = readBridgeError(value["error"]);
  if (error === null) {
    return null;
  }
  const diagnostic = value["diagnostic"];
  const text =
    typeof diagnostic === "string" && diagnostic.length > 0 ? diagnostic : stderr.trim();
  const outcome: LocalOutcome = { value: { ok: false, status, error }, exit_code: exitCode };
  return text.length === 0 ? outcome : { ...outcome, diagnostic: text };
}

function kernelBridgePath(env: CliEnvironment): string {
  const override = env["EVOPLUG_KERNEL_LOCAL_CLI"];
  if (override !== undefined && override.length > 0) {
    return override;
  }
  return fileURLToPath(new URL("../../kernel/dist/local-cli.js", import.meta.url));
}

function kernelServePath(): string {
  return fileURLToPath(new URL("../../kernel/dist/main.js", import.meta.url));
}

function cancelledEnvelope(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_CANCELLED",
    category: "deadline",
    message_key: "error.request.cancelled",
    stage: "request_control",
    details: { kind: "none" }
  });
}

/** Runs one command through the kernel bridge and re-wraps its JSON result. */
function spawnBridge(request: LocalCliRequest, bridgePath: string): Promise<LocalOutcome> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [bridgePath], { stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve(
        failure(
          cliInternalError("cli.local_bridge_spawn_failed"),
          EXIT_UNAVAILABLE,
          "the kernel local command bridge could not be started; build @evoplug/app-kernel first."
        )
      );
      return;
    }

    let settled = false;
    let overflow = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const onSigint = (): void => {
      child.kill("SIGINT");
    };
    const onSigterm = (): void => {
      child.kill("SIGTERM");
    };
    const removeSignals = (): void => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
    };
    const finish = (outcome: LocalOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      removeSignals();
      resolve(outcome);
    };

    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);

    child.stdout.on("data", (chunk: Buffer): void => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > LOCAL_CLI_MAX_OUTPUT_BYTES) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer): void => {
      stderrBytes += chunk.length;
      if (stderrBytes <= LOCAL_CLI_MAX_OUTPUT_BYTES) {
        stderrChunks.push(chunk);
      }
    });
    child.once("error", (error: Error): void => {
      finish(
        failure(
          cliInternalError(`cli.local_bridge_error:${error.name}`),
          EXIT_UNAVAILABLE,
          "the kernel local command bridge could not be started; build @evoplug/app-kernel first."
        )
      );
    });
    child.once("close", (code: number | null): void => {
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (overflow) {
        finish(
          failure(
            cliInternalError("cli.local_bridge_output_overflow"),
            EXIT_FAILED,
            "the kernel local command bridge produced an oversized response."
          )
        );
        return;
      }
      const text = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (text.length === 0) {
        finish(
          failure(
            cliInternalError(`cli.local_bridge_no_output:${code === null ? "signal" : String(code)}`),
            code === null ? EXIT_FAILED : EXIT_UNAVAILABLE,
            stderr.trim()
          )
        );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const outcome = readBridgeOutcome(parsed, stderr);
      finish(outcome ?? failure(cliInternalError("cli.local_bridge_invalid_result"), EXIT_FAILED, stderr.trim()));
    });

    if (child.stdin === null) {
      finish(failure(cliInternalError("cli.local_bridge_stdin_unavailable"), EXIT_UNAVAILABLE));
      return;
    }
    child.stdin.on("error", (): void => {
      // the bridge may exit before reading; the close handler reports the outcome
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/**
 * Reads the `configure --credential-stdin` value. It is an external secret
 * reference, not the secret: stdout, stderr and logs never receive it, and it
 * is forwarded to the kernel bridge only inside the internal request.
 */
export async function readCredentialRefFromStdin(): Promise<Result<string, ErrorEnvelope>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += buffer.length;
      if (bytes > MAX_CREDENTIAL_REF_BYTES) {
        return {
          ok: false,
          status: "rejected",
          error: cliFieldError("--credential-stdin", "secret_ref_too_long")
        };
      }
      chunks.push(buffer);
    }
  } catch {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--credential-stdin", "stdin_unreadable")
    };
  }
  const text = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/u, "");
  if (text.length === 0) {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--credential-stdin", "empty_secret_ref")
    };
  }
  if (/[\r\n]/u.test(text)) {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--credential-stdin", "single_secret_ref_required")
    };
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return {
        ok: false,
        status: "rejected",
        error: cliFieldError("--credential-stdin", "control_character")
      };
    }
  }
  return { ok: true, status: "ok", value: text };
}

/**
 * Reads the `setup jev --jev-key-stdin` value. Unlike `--credential-stdin`
 * this is the key itself: it is forwarded to the kernel bridge only inside the
 * internal request, and the kernel writes it to the 0600 key file. It is never
 * printed, logged or placed in argv.
 */
export async function readJevKeyFromStdin(): Promise<Result<string, ErrorEnvelope>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += buffer.length;
      if (bytes > MAX_SECRET_BYTES) {
        return {
          ok: false,
          status: "rejected",
          error: cliFieldError("--jev-key-stdin", "secret_too_long")
        };
      }
      chunks.push(buffer);
    }
  } catch {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--jev-key-stdin", "stdin_unreadable")
    };
  }
  const text = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/u, "");
  if (text.length === 0) {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--jev-key-stdin", "empty_secret")
    };
  }
  if (/[\r\n]/u.test(text)) {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--jev-key-stdin", "single_line_required")
    };
  }
  return { ok: true, status: "ok", value: text };
}

interface ReleaseManifest {
  readonly host?: unknown;
}

type PackageHost =
  | { readonly kind: "missing"; readonly root: string }
  | { readonly kind: "invalid"; readonly root: string; readonly reason: string }
  | { readonly kind: "ok"; readonly host: string; readonly root: string };

/**
 * Resolves the host named by a release package's `MANIFEST.json`.
 *
 * `bin/evolve` runs `apps/cli/dist/main.js`, so the package root is three
 * directories above this module. A development checkout has no MANIFEST and
 * requires an explicit `evolve setup <host>`; a MANIFEST that exists but does
 * not name a host is a broken package, not a development checkout, and must be
 * reported instead of silently degrading to "no packaged host".
 */
async function readPackageHost(): Promise<PackageHost> {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const manifestUrl = new URL("../../../MANIFEST.json", import.meta.url);
  let text: string;
  try {
    text = await readFile(manifestUrl, "utf8");
  } catch (error) {
    const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : "";
    return code === "ENOENT"
      ? { kind: "missing", root }
      : { kind: "invalid", root, reason: "unreadable_manifest" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid", root, reason: "invalid_json" };
  }
  if (!isRecord(parsed)) {
    return { kind: "invalid", root, reason: "manifest_not_object" };
  }
  const host = (parsed as ReleaseManifest).host;
  if (typeof host !== "string" || host.length === 0) {
    return { kind: "invalid", root, reason: "host_missing" };
  }
  return { kind: "ok", host, root };
}

export const JEV_DEFAULT_ENDPOINT =
  "https://openrouter.ai/api/v1/chat/completions";
export const JEV_DEFAULT_MODEL = "openai/gpt-4.1-nano";

export interface JevSetupPrompt {
  question(message: string): Promise<string>;
  /** Must not echo the answer. */
  secret(message: string): Promise<string>;
}

export interface JevSetupResolution {
  readonly configure: boolean;
  readonly endpoint?: string;
  readonly model?: string;
  readonly key?: string;
}

/**
 * Resolves the Jev answers for `setup` (optional) and `setup jev` (explicit).
 *
 * Interactive: URL and model default to OpenRouter's chat path and
 * `openai/gpt-4.1-nano`; the key prompt is hidden. `setup` may decline the
 * whole step. Non-interactive: `setup` configures only with `--yes` plus a
 * credential source; `setup jev` keeps its required flags.
 */
export async function resolveJevSetupAnswers(input: {
  readonly command: "setup" | "setup_jev";
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly skip_jev: boolean;
  readonly endpoint: string | null;
  readonly model: string | null;
  readonly key: string | null;
  readonly credential_env: string | null;
  readonly prompt: JevSetupPrompt;
}): Promise<Result<JevSetupResolution, ErrorEnvelope>> {
  const fallback = {
    endpoint: input.endpoint ?? JEV_DEFAULT_ENDPOINT,
    model: input.model ?? JEV_DEFAULT_MODEL
  };
  if (input.command === "setup" && input.skip_jev) {
    return { ok: true, status: "ok", value: { configure: false } };
  }
  if (!input.interactive) {
    if (input.command === "setup_jev") {
      // Required flags are validated by the kernel; do not invent defaults
      // for a non-interactive invocation.
      return {
        ok: true,
        status: "ok",
        value: {
          configure: true,
          ...(input.endpoint === null ? {} : { endpoint: input.endpoint }),
          ...(input.model === null ? {} : { model: input.model }),
          ...(input.key === null ? {} : { key: input.key })
        }
      };
    }
    if (!input.yes) {
      return { ok: true, status: "ok", value: { configure: false } };
    }
    const hasCredential = input.key !== null || input.credential_env !== null;
    return {
      ok: true,
      status: "ok",
      value: hasCredential
        ? { configure: true, ...fallback, ...(input.key === null ? {} : { key: input.key }) }
        : { configure: false }
    };
  }
  if (input.command === "setup") {
    const answer = (await input.prompt.question("配置 Jev？[Y/n] ")).trim().toLowerCase();
    if (answer === "n" || answer === "no") {
      return { ok: true, status: "ok", value: { configure: false } };
    }
  }
  const endpointAnswer = input.endpoint === null
    ? (await input.prompt.question(`Jev endpoint [${JEV_DEFAULT_ENDPOINT}] `)).trim()
    : input.endpoint;
  const modelAnswer = input.model === null
    ? (await input.prompt.question(`Jev model [${JEV_DEFAULT_MODEL}] `)).trim()
    : input.model;
  const endpoint = endpointAnswer.length === 0 ? JEV_DEFAULT_ENDPOINT : endpointAnswer;
  const model = modelAnswer.length === 0 ? JEV_DEFAULT_MODEL : modelAnswer;
  let key = input.key;
  if (key === null && input.credential_env === null) {
    const secret = (await input.prompt.secret("Jev key（隐藏输入，留空跳过）：")).trim();
    key = secret.length === 0 ? null : secret;
  }
  if (key === null && input.credential_env === null) {
    if (input.command === "setup_jev") {
      return {
        ok: false,
        status: "rejected",
        error: cliFieldError("--jev-key-stdin", "missing_credential_source")
      };
    }
    return { ok: true, status: "ok", value: { configure: false } };
  }
  return {
    ok: true,
    status: "ok",
    value: {
      configure: true,
      endpoint,
      model,
      ...(key === null ? {} : { key })
    }
  };
}

/** Raw-mode prompt that never echoes the typed key. */
async function promptHidden(message: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return "";
  process.stdout.write(message);
  return await new Promise((resolve, reject) => {
    const wasRaw = stdin.isRaw === true;
    let value = "";
    const cleanup = (): void => {
      stdin.off("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
    };
    const finish = (): void => {
      cleanup();
      process.stdout.write("\n");
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const character of text) {
        if (character === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new Error("cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += character;
      }
    };
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

function defaultJevPrompt(): JevSetupPrompt {
  return {
    async question(message: string): Promise<string> {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(message);
      } finally {
        rl.close();
      }
    },
    secret: promptHidden
  };
}

function stringOf(parsed: ParsedCommand, name: string): string | null {
  const value = parsed.options.get(name);
  return typeof value === "string" ? value : null;
}

async function readStdinKeyIfRequested(
  parsed: ParsedCommand
): Promise<Result<string | null, ErrorEnvelope>> {
  if (!optionFlag(parsed, "jev-key-stdin")) return { ok: true, status: "ok", value: null };
  if (process.stdin.isTTY) {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--jev-key-stdin", "stdin_is_tty")
    };
  }
  const key = await readJevKeyFromStdin();
  return key.ok ? { ok: true, status: "ok", value: key.value } : key;
}

async function applyJevAnswers(
  parsed: ParsedCommand,
  resolution: JevSetupResolution
): Promise<ParsedCommand> {
  const options = new Map(parsed.options);
  if (resolution.configure) {
    if (resolution.endpoint !== undefined) options.set("jev-endpoint", resolution.endpoint);
    if (resolution.model !== undefined) options.set("jev-model", resolution.model);
    if (resolution.key !== undefined) options.set("jev-key-stdin", resolution.key);
  } else {
    // A Boolean flag left behind after a declined Jev step would be forwarded
    // to the bridge as if a key source had been chosen. The key itself, when
    // stdin supplied one, has already been consumed exactly once.
    options.delete("jev-key-stdin");
  }
  return { ...parsed, options };
}

/**
 * `evolve setup [<host>]` fills the host and the packaged artifact directory
 * before the kernel bridge runs, then resolves the optional Jev step.
 * `evolve setup jev` resolves the same defaults and prompts.
 */
async function prepareSetupArguments(parsed: ParsedCommand): Promise<Result<ParsedCommand, ErrorEnvelope>> {
  const isSetupJev = parsed.spec.id === "setup.jev";
  if (parsed.spec.id !== "setup" && !isSetupJev) {
    return { ok: true, status: "ok", value: parsed };
  }
  // `--skip-jev` means the key cannot be used, so stdin is not consumed at
  // all. Supplying both flags is contradictory: report it instead of reading
  // and silently dropping a piped secret.
  const skipJev = !isSetupJev && optionFlag(parsed, "skip-jev");
  if (skipJev && optionFlag(parsed, "jev-key-stdin")) {
    return {
      ok: false,
      status: "rejected",
      error: cliFieldError("--skip-jev", "conflicts_with_jev_key_stdin")
    };
  }
  const stdinKey: Result<string | null, ErrorEnvelope> = skipJev
    ? { ok: true, status: "ok", value: null }
    : await readStdinKeyIfRequested(parsed);
  if (!stdinKey.ok) return stdinKey;
  const interactive = process.stdin.isTTY === true && !optionFlag(parsed, "yes");
  const answers = await resolveJevSetupAnswers({
    command: isSetupJev ? "setup_jev" : "setup",
    interactive,
    yes: optionFlag(parsed, "yes"),
    skip_jev: skipJev,
    endpoint: stringOf(parsed, isSetupJev ? "jev-endpoint" : "jev-endpoint"),
    model: stringOf(parsed, "jev-model"),
    key: stdinKey.value,
    credential_env: stringOf(parsed, "credential-env"),
    prompt: defaultJevPrompt()
  });
  if (!answers.ok) return answers;
  const withJev = await applyJevAnswers(parsed, answers.value);
  if (!isSetupJev) {
    if (!interactive && !answers.value.configure && stdinKey.value !== null && !optionFlag(parsed, "yes")) {
      // Silently dropping a piped key hides the real problem: the non-interactive
      // path only configures Jev under `--yes`.
      return {
        ok: false,
        status: "rejected",
        error: cliFieldError("--yes", "required_with_jev_key_stdin")
      };
    }
    const explicit = withJev.positionals[0];
    const pkg = await readPackageHost();
    if (pkg.kind === "invalid") {
      return {
        ok: false,
        status: "rejected",
        error: cliFieldError("MANIFEST.json", `invalid_release_package:${pkg.reason}`)
      };
    }
    const host = explicit ?? (pkg.kind === "ok" ? pkg.host : null);
    if (host === null || host.length === 0) {
      return {
        ok: false,
        status: "rejected",
        error: cliFieldError("host", "host_required_outside_release_package")
      };
    }
    const positionals = explicit === undefined ? [host] : [...withJev.positionals];
    const options = new Map(withJev.options);
    if (!options.has("artifact-dir")) {
      const runtimeDir = join(pkg.root, "runtime", host);
      const runtimeReady = await probePath(runtimeDir).then((probe) => probe.kind === "directory");
      if (!runtimeReady && explicit === undefined) {
        // A release package always ships `runtime/<host>`; its absence means
        // the tarball is incomplete, not that the user forgot a flag.
        return {
          ok: false,
          status: "rejected",
          error: cliFieldError("runtime", `release_package_missing_runtime:${host}`)
        };
      }
      if (runtimeReady) {
        options.set("artifact-dir", runtimeDir);
      }
    }
    return {
      ok: true,
      status: "ok",
      value: { ...withJev, positionals, options }
    };
  }
  return { ok: true, status: "ok", value: withJev };
}

/**
 * Interactive uninstall confirmation. `--yes` skips it; the skill question
 * defaults to keeping adopted skills, matching the kernel default.
 */
async function promptUninstall(parsed: ParsedCommand): Promise<ParsedCommand | null> {
  if (optionFlag(parsed, "yes") || !process.stdin.isTTY) {
    return parsed;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const keep = (await rl.question("保留已采纳的 skill？[Y/n] ")).trim().toLowerCase();
    const confirm = (await rl.question("确认停止 serve、detach 宿主并卸载？[y/N] ")).trim().toLowerCase();
    if (confirm !== "y" && confirm !== "yes") {
      return null;
    }
    if (keep === "n" || keep === "no") {
      const options = new Map(parsed.options);
      options.set("remove-skills", true);
      return { ...parsed, options };
    }
    return parsed;
  } finally {
    rl.close();
  }
}

async function runBridgeCommand(parsed: ParsedCommand, env: CliEnvironment): Promise<LocalOutcome> {
  const home = resolveCliHome(parsed.home, env);
  if (!home.ok) {
    return failure(home.error, exitCodeForFailure(home.status, home.error));
  }
  const options: Record<string, LocalCliOptionValue> = {};
  for (const [key, value] of parsed.options) {
    options[key] = value;
  }
  if (
    parsed.spec.id === "configure" &&
    optionFlag(parsed, "credential-stdin") &&
    !optionFlag(parsed, "show")
  ) {
    const secretRef = await readCredentialRefFromStdin();
    if (!secretRef.ok) {
      return failure(secretRef.error, EXIT_USAGE);
    }
    options["credential-stdin"] = secretRef.value;
  }
  // `setup`/`setup jev` materialize the stdin key in
  // `prepareSetupArguments` (as a string option) before reaching this bridge,
  // so stdin is read exactly once there and must not be drained again here.
  const request: LocalCliRequest = {
    schema_version: LOCAL_CLI_REQUEST_SCHEMA,
    command: parsed.spec.id,
    positionals: parsed.positionals,
    options,
    home: home.value,
    json: parsed.json
  };
  return spawnBridge(request, kernelBridgePath(env));
}

/**
 * The kernel writes its startup failure as one JSON object on stderr. `serve`
 * inherits that stream in human mode; with `--json` the CLI must forward the
 * real envelope instead of inventing one from the numeric exit code.
 */
function readServeFailureEnvelope(text: string): ErrorEnvelope | null {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined || !line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(parsed) && typeof parsed["code"] === "string") {
      return parsed as unknown as ErrorEnvelope;
    }
  }
  return null;
}

/** `serve` execs the kernel process entrypoint; there is no CLI stdout body. */
async function runServeLocal(parsed: ParsedCommand, env: CliEnvironment): Promise<LocalOutcome> {
  const home = resolveCliHome(parsed.home, env);
  if (!home.ok) {
    return failure(home.error, exitCodeForFailure(home.status, home.error));
  }
  const argv = [kernelServePath(), "serve", "--home", home.value];
  if (optionFlag(parsed, "foreground")) {
    argv.push("--foreground");
  }
  const idleExitMs = parsed.options.get("idle-exit-ms");
  if (typeof idleExitMs === "string") {
    argv.push("--idle-exit-ms", idleExitMs);
  }
  for (const name of ["generation-binding-key", "generation-executable"]) {
    const value = parsed.options.get(name);
    if (typeof value === "string") argv.push(`--${name}`, value);
  }
  const credentialEnv = parsed.options.get("jev-credential-env");
  if (typeof credentialEnv === "string") {
    argv.push("--jev-credential-env", credentialEnv);
  }
  const credentialRef = parsed.options.get("jev-credential-ref");
  if (typeof credentialRef === "string") {
    argv.push("--jev-credential-ref", credentialRef);
  }
  const allowedHosts = parsed.options.get("jev-allowed-hosts");
  if (typeof allowedHosts === "string") {
    for (const host of allowedHosts.split(",").map((value) => value.trim()).filter((value) => value.length > 0)) {
      argv.push("--jev-allowed-host", host);
    }
  }
  const allowedHost = parsed.options.get("jev-allowed-host");
  if (typeof allowedHost === "string") {
    argv.push("--jev-allowed-host", allowedHost);
  }
  for (const name of ["config-reload-host", "config-reload-executable", "config-reload-workspace"]) {
    const value = parsed.options.get(name);
    if (typeof value === "string") argv.push(`--${name}`, value);
  }
  return new Promise((resolve) => {
    let child;
    const capture = parsed.json;
    try {
      child = spawn(process.execPath, argv, {
        stdio: capture ? ["ignore", "inherit", "pipe"] : "inherit"
      });
    } catch {
      resolve(
        failure(
          cliInternalError("cli.kernel_serve_spawn_failed"),
          EXIT_UNAVAILABLE,
          "the kernel entrypoint could not be started; build @evoplug/app-kernel first."
        )
      );
      return;
    }
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    if (capture) {
      child.stderr?.on("data", (chunk: Buffer): void => {
        if (stderrBytes > 65_536) return;
        stderrBytes += chunk.length;
        stderrChunks.push(chunk);
      });
    }
    const onSigint = (): void => {
      child.kill("SIGINT");
    };
    const onSigterm = (): void => {
      child.kill("SIGTERM");
    };
    const removeSignals = (): void => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
    };
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    child.once("error", (error: Error): void => {
      removeSignals();
      resolve(failure(cliInternalError(`cli.kernel_serve_error:${error.name}`), EXIT_UNAVAILABLE));
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null): void => {
      removeSignals();
      const exitCode =
        code ?? (signal === "SIGINT" ? EXIT_CANCELLED : EXIT_FAILED);
      if (exitCode === EXIT_OK) {
        resolve(success({ status: "stopped" }));
        return;
      }
      if (exitCode === EXIT_CANCELLED) {
        resolve(failure(cancelledEnvelope(), EXIT_CANCELLED));
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString("utf8");
      const reported = stderrText.length === 0 ? null : readServeFailureEnvelope(stderrText);
      if (reported !== null) {
        resolve(failure(reported, exitCode));
        return;
      }
      resolve(
        failure(
          cliInternalError(`cli.kernel_serve_exit:${String(exitCode)}`),
          exitCode,
          stderrText.trim().length === 0 ? undefined : stderrText.trim()
        )
      );
    });
  });
}

async function resolveReadyHome(
  parsed: ParsedCommand,
  env: CliEnvironment
): Promise<Result<string, ErrorEnvelope>> {
  const home = resolveCliHome(parsed.home, env);
  if (!home.ok) {
    return home;
  }
  const ready = await ensureInitialized(home.value);
  if (!ready.ok) {
    return ready;
  }
  return home;
}

/** Doctor view of the Unix socket path limit (macOS 104, Linux 108 bytes). */
export function socketPathCheck(socketPath: string): DoctorCheck {
  const bytes = Buffer.byteLength(socketPath, "utf8");
  const fits = socketPathFits(socketPath);
  return {
    name: "socket_path_length",
    status: fits ? "ok" : "fail",
    detail: fits
      ? `${String(bytes)} bytes within the platform limit`
      : `${String(bytes)} bytes exceeds the ${String(socketPathLimit())} byte Unix socket limit; move EVOPLUG_HOME to a shorter directory`
  };
}

async function runDoctor(parsed: ParsedCommand, env: CliEnvironment): Promise<LocalOutcome> {
  const home = await resolveReadyHome(parsed, env);
  if (!home.ok) {
    return failure(home.error, exitCodeForFailure(home.status, home.error));
  }
  const paths = homePaths(home.value);
  const checks: DoctorCheck[] = [];

  const homeProbe = await probePath(home.value);
  const homeOk = homeProbe.kind === "directory" && homeProbe.mode === HOME_DIR_MODE;
  checks.push({
    name: "home",
    status: homeOk ? "ok" : "fail",
    detail: homeOk
      ? "directory mode 0700"
      : `expected directory mode 0700, got ${homeProbe.kind} mode ${homeProbe.mode.toString(8)}`
  });

  checks.push(await probeFile(paths.init_complete_path, "init.complete.json", "file", HOME_FILE_MODE, false));
  checks.push(await probeJsonFile(paths.config_path, "config.json"));
  checks.push(
    await probeFile(paths.runtime_dir, "runtime", "directory", HOME_DIR_MODE, false)
  );
  checks.push(socketPathCheck(paths.socket_path));
  checks.push(
    await probeFile(paths.socket_path, "kernel.sock", "socket", HOME_FILE_MODE, true)
  );
  checks.push(
    await probeFile(paths.token_path, "ipc.token", "file", HOME_FILE_MODE, true)
  );
  checks.push(await probeEndpoint(paths.endpoint_path));
  checks.push(await probeKernel(home.value, paths.endpoint_path, paths.token_path));
  const jevSecret = await probeJevSecretIfConfigured(paths.config_path, home.value, env);
  if (jevSecret !== null) checks.push(jevSecret);

  const failed = checks.some((check) => check.status === "fail");
  const degraded = checks.some((check) => check.status === "warn");
  const report: DoctorReport = {
    schema_version: "rsi.cli_doctor/1",
    home: home.value,
    status: failed ? "fail" : degraded ? "warn" : "ok",
    checks
  };
  return {
    value: { ok: true, status: "ok", value: encodeResultValue(report) },
    exit_code: failed ? EXIT_FAILED : degraded ? EXIT_DEGRADED : EXIT_OK
  };
}

/**
 * Doctor check for the `secret:jev` credential file. It runs only when the
 * persisted config names that reference, and it reports mode problems without
 * ever reading the secret bytes.
 */
async function probeJevSecretIfConfigured(
  configPath: string,
  home: string,
  env: CliEnvironment
): Promise<DoctorCheck | null> {
  let configured = false;
  const status = await readJevStatusLocal(home, env);
  if (isRecord(status) && status["credential_ref"] === "secret:jev") {
    configured = true;
  }
  if (!configured) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(configPath, "utf8"));
    } catch {
      return null;
    }
    const backend = isRecord(parsed) && isRecord(parsed["review_backend"])
      ? parsed["review_backend"]
      : null;
    configured = backend?.["secret_ref"] === "secret:jev";
  }
  if (!configured) return null;
  const secretsDir = await probePath(join(home, "secrets"));
  if (secretsDir.kind !== "directory" || secretsDir.mode !== HOME_DIR_MODE) {
    return {
      name: "jev.key",
      status: "fail",
      detail: `secrets/ must be a directory mode 0700, got ${secretsDir.kind} mode ${secretsDir.mode.toString(8)}`
    };
  }
  const secret = await probePath(join(home, "secrets", "jev.key"));
  if (secret.kind === "missing") {
    return {
      name: "jev.key",
      status: "fail",
      detail: "missing; rerun evolve setup jev or evolve configure jev"
    };
  }
  if (secret.kind !== "file") {
    return { name: "jev.key", status: "fail", detail: `expected a regular file, got ${secret.kind}` };
  }
  if (secret.mode !== HOME_FILE_MODE) {
    return {
      name: "jev.key",
      status: "fail",
      detail: `expected mode 0600, got ${secret.mode.toString(8)}`
    };
  }
  return { name: "jev.key", status: "ok", detail: "file mode 0600" };
}

async function probeFile(
  path: string,
  name: string,
  expectedKind: PathKind,
  expectedMode: number,
  missingIsWarn: boolean
): Promise<DoctorCheck> {
  const probe = await probePath(path);
  if (probe.kind === "missing") {
    return { name, status: missingIsWarn ? "warn" : "fail", detail: "missing" };
  }
  if (probe.kind !== expectedKind) {
    return { name, status: "fail", detail: `expected ${expectedKind}, got ${probe.kind}` };
  }
  if (probe.mode !== expectedMode) {
    return {
      name,
      status: "fail",
      detail: `expected mode ${expectedMode.toString(8)}, got ${probe.mode.toString(8)}`
    };
  }
  return { name, status: "ok", detail: `${expectedKind} mode ${expectedMode.toString(8)}` };
}

async function probeJsonFile(path: string, name: string): Promise<DoctorCheck> {
  const base = await probeFile(path, name, "file", HOME_FILE_MODE, false);
  if (base.status !== "ok") {
    return base;
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { name, status: "fail", detail: "must be a JSON object" };
    }
    return { name, status: "ok", detail: "JSON object, mode 0600" };
  } catch {
    return { name, status: "fail", detail: "invalid JSON" };
  }
}

async function probeEndpoint(path: string): Promise<DoctorCheck> {
  const probe = await probePath(path);
  if (probe.kind === "missing") {
    return { name: "endpoint.json", status: "warn", detail: "missing; kernel not running" };
  }
  if (probe.kind !== "file" || probe.mode !== HOME_FILE_MODE) {
    return { name: "endpoint.json", status: "fail", detail: "expected file mode 0600" };
  }
  const descriptor = await readEndpointDescriptor(path);
  if (!descriptor.ok) {
    return { name: "endpoint.json", status: "fail", detail: descriptor.reason };
  }
  return { name: "endpoint.json", status: "ok", detail: "descriptor present" };
}

/** Read-only `status.get` probe; no token or path is printed. */
async function probeKernel(
  home: string,
  endpointPath: string,
  tokenPath: string
): Promise<DoctorCheck> {
  const endpoint = await probePath(endpointPath);
  const token = await probePath(tokenPath);
  if (endpoint.kind === "missing" || token.kind === "missing") {
    return { name: "kernel", status: "warn", detail: "not running (no runtime endpoint)" };
  }
  const client = await IpcClient.connect({
    evoplug_home: home,
    client_id: newId("adp"),
    client_kind: "cli",
    product_version: PRODUCT_VERSION,
    connect_timeout_ms: 1000
  });
  if (!client.ok) {
    return { name: "kernel", status: "warn", detail: `unreachable: ${client.error.code}` };
  }
  try {
    const status = await client.value.request(
      "status.get",
      { include: [...CLI_STATUS_AXES] },
      { deadline_ms: 5000 }
    );
    if (!status.ok) {
      return { name: "kernel", status: "warn", detail: `status.get failed: ${status.error.code}` };
    }
    return {
      name: "kernel",
      status: status.value.status === "ready" ? "ok" : "warn",
      detail: `status.get: ${status.value.status}`
    };
  } finally {
    client.value.close();
  }
}

async function runConfigure(parsed: ParsedCommand, env: CliEnvironment): Promise<LocalOutcome> {
  if (!optionFlag(parsed, "show")) {
    return runBridgeCommand(parsed, env);
  }
  if (parsed.options.has("input") || optionFlag(parsed, "credential-stdin")) {
    return runBridgeCommand(parsed, env);
  }
  const home = await resolveReadyHome(parsed, env);
  if (!home.ok) {
    return failure(home.error, exitCodeForFailure(home.status, home.error));
  }
  try {
    const text = await readFile(homePaths(home.value).config_path, "utf8");
    const parsedConfig: unknown = JSON.parse(text);
    return success(parsedConfig);
  } catch {
    return failure(cliHomeIncompatibleError("unreadable_config"), EXIT_UNAVAILABLE);
  }
}

/**
 * Local read-only `status` fallback used when no kernel is running (G2).
 * It executes the bridge's `status.local` command against a read-only
 * connection; it never acquires the writer lock.
 */
export async function runStatusLocalCommand(
  parsed: ParsedCommand,
  env: CliEnvironment
): Promise<LocalOutcome> {
  const home = await resolveReadyHome(parsed, env);
  if (!home.ok) {
    return failure(home.error, exitCodeForFailure(home.status, home.error));
  }
  return spawnBridge(
    {
      schema_version: LOCAL_CLI_REQUEST_SCHEMA,
      command: "status.local",
      positionals: [],
      options: {},
      home: home.value,
      json: parsed.json
    },
    kernelBridgePath(env)
  );
}

/**
 * Reads the Jev configuration projection for `evolve status`. It is a separate
 * read-only bridge call because `status.get` has a closed schema and cannot
 * carry an extra axis.
 */
export async function readJevStatusLocal(
  home: string,
  env: CliEnvironment
): Promise<JsonValue | null> {
  const outcome = await spawnBridge(
    {
      schema_version: LOCAL_CLI_REQUEST_SCHEMA,
      command: "jev.status",
      positionals: [],
      options: {},
      home,
      json: true
    },
    kernelBridgePath(env)
  );
  return outcome.value.ok ? outcome.value.value : null;
}

/** Applied host registrations and the latest observed host version. */
export async function readHostsStatusLocal(
  home: string,
  env: CliEnvironment
): Promise<JsonValue | null> {
  const outcome = await spawnBridge(
    {
      schema_version: LOCAL_CLI_REQUEST_SCHEMA,
      command: "hosts.status",
      positionals: [],
      options: {},
      home,
      json: true
    },
    kernelBridgePath(env)
  );
  return outcome.value.ok ? outcome.value.value : null;
}

/** Dispatches one local command. */
export async function runLocalCommand(
  parsed: ParsedCommand,
  env: CliEnvironment
): Promise<LocalOutcome> {
  const execution = parsed.spec.execution;
  if (execution.kind !== "local") {
    return failure(cliUnsupportedCommandError(parsed.spec.id), EXIT_UNAVAILABLE);
  }
  switch (execution.handler) {
    case "doctor":
      if (parsed.options.has("probe")) {
        return runBridgeCommand(parsed, env);
      }
      return runDoctor(parsed, env);
    case "configure":
      return runConfigure(parsed, env);
    case "setup":
    case "setup.jev": {
      const prepared = await prepareSetupArguments(parsed);
      if (!prepared.ok) {
        return failure(prepared.error, EXIT_USAGE);
      }
      return runBridgeCommand(prepared.value, env);
    }
    case "uninstall": {
      const confirmed = await promptUninstall(parsed);
      if (confirmed === null) {
        return failure(cancelledEnvelope(), EXIT_CANCELLED);
      }
      return runBridgeCommand(confirmed, env);
    }
    case "configure.jev":
    case "configure.generation":
    case "configure.show":
    case "features.list":
    case "features.enable":
    case "features.disable":
      return runBridgeCommand(parsed, env);
    case "serve":
      return runServeLocal(parsed, env);
    case "init":
    case "install":
    case "attach":
    case "detach":
    case "review":
    case "skills.pending":
    case "skills.show":
    case "skills.ask":
    case "skills.diff":
    case "skills.adopt":
    case "skills.disable":
    case "skills.revoke":
    case "skills.resolve":
    case "grant.issue":
    case "grant.revoke":
    case "grant.list":
    case "test.confirm":
    case "export":
    case "import":
      return runBridgeCommand(parsed, env);
    default:
      return unsupported(execution.handler);
  }
}
