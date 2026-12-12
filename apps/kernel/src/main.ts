/**
 * `evolve serve` process entrypoint (DD-FND-101).
 *
 * Flags: `--foreground` (always foreground; accepted for the documented
 * command line), `--json` (serve has no stdout business output), `--home DIR`.
 * The config-reload triple (`--config-reload-host`,
 * `--config-reload-executable`, `--config-reload-workspace`) is all-or-none and
 * must contain an absolute executable and workspace; it selects the persisted
 * approved host binding and never discovers a path from the user's home.
 * Exit codes: 0 on SIGTERM, 130 on SIGINT/SIGTERM-as-user-cancel, 2 on bad
 * arguments, 3 when uninitialized or schema-unsupported, 4 when another kernel
 * holds the lock, 5 when startup ends degraded.
 */

import { pathToFileURL } from "node:url";
import { isAbsolute } from "node:path";
import { PRODUCT_VERSION, isHash, isHostId, type ErrorEnvelope, type Hash, type HostId } from "@evoplug/core";
import {
  JEV_CREDENTIAL_REF,
  jevEndpointHost,
  jevSecretPermissionHint,
  kernelError,
  normalizeJevAuthorizationHeader,
  readJevSecret,
  readJevSecretState,
  readPersistedJevProfile,
  resolveEvoplugHome,
  type JevTransportInjection,
  type PersistedJevProfile
} from "@evoplug/kernel";
import { bootstrapKernel } from "./bootstrap.js";
import type { PersistedConfigCompositionOptions } from "./config-persisted-composition.js";

export { PRODUCT_VERSION };

export interface ServeArguments {
  readonly home: string;
  readonly json: boolean;
  readonly foreground: boolean;
  readonly generation_binding_key?: Hash;
  readonly generation_executable?: string;
  /** Explicit host-owned credential environment variable name. */
  readonly jev_credential_env?: string;
  /** Persisted credential reference this process is authorized to resolve. */
  readonly jev_credential_ref?: string;
  /** Explicit endpoint host authorization supplied by the invoking host. */
  readonly jev_allowed_hosts: readonly string[];
  /**
   * Exit after this many milliseconds with no connections, no unexpired
   * leases, no queued jobs and no pending recovery. Omitted keeps the kernel
   * resident until a signal.
   */
  readonly idle_exit_ms?: number;
  /**
   * Selected persisted host for the default config-reload path. Present only
   * together with the executable and workspace.
   */
  readonly config_reload_host?: HostId;
  /** Absolute native executable of the selected approved host binding. */
  readonly config_reload_executable?: string;
  /** Absolute workspace passed to the host SDK. */
  readonly config_reload_workspace?: string;
}

type ServeParse =
  | { readonly ok: true; readonly value: ServeArguments }
  | { readonly ok: false; readonly error: ErrorEnvelope };

/** Parses `serve` arguments; unknown flags are exit-2 schema errors. */
export function parseServeArguments(argv: readonly string[], env: { readonly [key: string]: string | undefined }): ServeParse {
  let home: string | undefined;
  let json = false;
  let foreground = false;
  let idleExitMs: number | undefined;
  let generationBindingKey: Hash | undefined;
  let generationExecutable: string | undefined;
  let jevCredentialEnv: string | undefined;
  let jevCredentialRef: string | undefined;
  let configReloadHost: HostId | undefined;
  let configReloadExecutable: string | undefined;
  let configReloadWorkspace: string | undefined;
  const jevAllowedHosts: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--foreground") {
      foreground = true;
      continue;
    }
    if (arg === "--idle-exit-ms" || arg.startsWith("--idle-exit-ms=")) {
      const inline = arg.includes("=");
      const value = inline ? arg.slice("--idle-exit-ms=".length) : argv[index + 1];
      if (value === undefined || value.length === 0 || !/^[1-9][0-9]*$/u.test(value)) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", {
            details: { kind: "field", path: "--idle-exit-ms", rule: "positive_int" }
          })
        };
      }
      idleExitMs = Number(value);
      if (!Number.isSafeInteger(idleExitMs)) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", {
            details: { kind: "field", path: "--idle-exit-ms", rule: "must_be_safe_integer" }
          })
        };
      }
      if (!inline) index += 1;
      continue;
    }
    if (arg === "--generation-binding-key" || arg.startsWith("--generation-binding-key=") ||
        arg === "--generation-executable" || arg.startsWith("--generation-executable=")) {
      const name = arg.split("=")[0]!;
      const inline = arg.includes("=");
      const value = inline ? arg.slice(name.length + 1) : argv[index + 1];
      if (value === undefined || value.length === 0 ||
          (name === "--generation-binding-key" ? !isHash(value) : !isAbsolute(value))) {
        return { ok: false, error: kernelError("E_SCHEMA", {
          details: { kind: "field", path: name, rule: name === "--generation-binding-key" ? "sha256_hash" : "absolute_executable" }
        }) };
      }
      if (name === "--generation-binding-key") generationBindingKey = value as Hash;
      else generationExecutable = value;
      if (!inline) index += 1;
      continue;
    }
    if (arg === "--jev-credential-env") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--jev-credential-env", rule: "missing_value" } })
        };
      }
      jevCredentialEnv = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--jev-credential-env=")) {
      const value = arg.slice("--jev-credential-env=".length);
      if (value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--jev-credential-env", rule: "empty_value" } })
        };
      }
      jevCredentialEnv = value;
      continue;
    }
    if (arg === "--jev-credential-ref") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--jev-credential-ref", rule: "missing_value" } })
        };
      }
      jevCredentialRef = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--jev-credential-ref=")) {
      const value = arg.slice("--jev-credential-ref=".length);
      if (value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--jev-credential-ref", rule: "empty_value" } })
        };
      }
      jevCredentialRef = value;
      continue;
    }
    if (arg === "--jev-allowed-host") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--jev-allowed-host", rule: "missing_value" } })
        };
      }
      jevAllowedHosts.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--jev-allowed-host=")) {
      const value = arg.slice("--jev-allowed-host=".length);
      if (value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--jev-allowed-host", rule: "empty_value" } })
        };
      }
      jevAllowedHosts.push(value);
      continue;
    }
    const reloadFlag = (
      arg === "--config-reload-host" || arg.startsWith("--config-reload-host=")
        ? "--config-reload-host"
        : arg === "--config-reload-executable" || arg.startsWith("--config-reload-executable=")
          ? "--config-reload-executable"
          : arg === "--config-reload-workspace" || arg.startsWith("--config-reload-workspace=")
            ? "--config-reload-workspace"
            : null
    );
    if (reloadFlag !== null) {
      const inline = arg.includes("=");
      const value = inline ? arg.slice(reloadFlag.length + 1) : argv[index + 1];
      if (value === undefined) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", {
            details: { kind: "field", path: reloadFlag, rule: "missing_value" }
          })
        };
      }
      if (value.length === 0) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", {
            details: { kind: "field", path: reloadFlag, rule: "empty_value" }
          })
        };
      }
      if (reloadFlag === "--config-reload-host") {
        if (!isHostId(value)) {
          return {
            ok: false,
            error: kernelError("E_SCHEMA", {
              details: { kind: "field", path: reloadFlag, rule: "host_id" }
            })
          };
        }
        configReloadHost = value;
      } else {
        if (!isAbsolute(value)) {
          return {
            ok: false,
            error: kernelError("E_SCHEMA", {
              details: { kind: "field", path: reloadFlag, rule: "absolute_path" }
            })
          };
        }
        if (reloadFlag === "--config-reload-executable") configReloadExecutable = value;
        else configReloadWorkspace = value;
      }
      if (!inline) index += 1;
      continue;
    }
    if (arg === "--home") {
      const value = argv[index + 1];
      if (value === undefined) {
        return {
          ok: false,
          error: kernelError("E_SCHEMA", { details: { kind: "field", path: "--home", rule: "missing_value" } })
        };
      }
      home = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--home=")) {
      home = arg.slice("--home=".length);
      continue;
    }
    return {
      ok: false,
      error: kernelError("E_SCHEMA", { details: { kind: "field", path: arg, rule: "unknown_flag" } })
    };
  }
  if (generationExecutable !== undefined && generationBindingKey === undefined) {
    return { ok: false, error: kernelError("E_SCHEMA", {
      details: { kind: "field", path: "--generation-executable", rule: "generation_binding_key_required" }
    }) };
  }
  const reloadProvided =
    configReloadHost !== undefined ||
    configReloadExecutable !== undefined ||
    configReloadWorkspace !== undefined;
  if (
    reloadProvided &&
    (configReloadHost === undefined ||
      configReloadExecutable === undefined ||
      configReloadWorkspace === undefined)
  ) {
    const missing =
      configReloadHost === undefined
        ? "--config-reload-host"
        : configReloadExecutable === undefined
          ? "--config-reload-executable"
          : "--config-reload-workspace";
    return {
      ok: false,
      error: kernelError("E_SCHEMA", {
        details: { kind: "field", path: missing, rule: "config_reload_triplet_incomplete" }
      })
    };
  }
  const resolved = resolveEvoplugHome({ explicit: home, env });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  return {
    ok: true,
    value: {
      home: resolved.value,
      json,
      foreground,
      ...(generationBindingKey === undefined ? {} : { generation_binding_key: generationBindingKey }),
      ...(generationExecutable === undefined ? {} : { generation_executable: generationExecutable }),
      ...(jevCredentialEnv === undefined ? {} : { jev_credential_env: jevCredentialEnv }),
      ...(jevCredentialRef === undefined ? {} : { jev_credential_ref: jevCredentialRef }),
      ...(idleExitMs === undefined ? {} : { idle_exit_ms: idleExitMs }),
      ...(configReloadHost === undefined ? {} : { config_reload_host: configReloadHost }),
      ...(configReloadExecutable === undefined
        ? {}
        : { config_reload_executable: configReloadExecutable }),
      ...(configReloadWorkspace === undefined
        ? {}
        : { config_reload_workspace: configReloadWorkspace }),
      jev_allowed_hosts: [...new Set(jevAllowedHosts)]
    }
  };
}

function writeStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Builds the process boundary from explicit host flags. The kernel never looks
 * up a provider, cc-switch database, keychain or default endpoint. A host may
 * name one environment variable containing its already-authorized credential;
 * the value is consumed only for the in-memory HTTP request and is never put in
 * diagnostics or durable state.
 */
/**
 * A persisted profile is joined back as `base_url + route` at dispatch time.
 * The profile columns were validated when written, but a hand-edited or
 * older record can still carry userinfo, a query or a fragment that would be
 * silently dropped; startup reports that instead of pretending to be ready.
 */
export function persistedJevEndpointProblem(
  persisted: PersistedJevProfile | null | undefined
): string | null {
  if (persisted === null || persisted === undefined) return null;
  let url: URL;
  try {
    url = new URL(`${persisted.base_url}${persisted.route}`);
  } catch {
    return "persisted_endpoint_invalid";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "persisted_endpoint_invalid";
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return "persisted_endpoint_invalid";
  }
  return null;
}

/**
 * True when the serve command names a credential environment variable but the
 * process does not carry it. The transport would compose but every request
 * would fail, so startup reports blocked instead of ready.
 */
export function jevCredentialMissing(
  args: ServeArguments,
  env: { readonly [key: string]: string | undefined }
): boolean {
  const name = args.jev_credential_env;
  return (
    name !== undefined &&
    args.jev_credential_ref !== undefined &&
    (env[name] ?? "").length === 0
  );
}

export function createJevTransportInjection(
  args: ServeArguments,
  env: { readonly [key: string]: string | undefined },
  persisted?: PersistedJevProfile | null
): JevTransportInjection | undefined {
  const credentialEnv = args.jev_credential_env;
  const explicitRef = args.jev_credential_ref;
  const persistedHost = persisted === null || persisted === undefined
    ? null
    : jevEndpointHost(persisted.base_url);
  const persistedRef = persisted === null || persisted === undefined
    ? undefined
    : persisted.credential_ref;
  const credentialRef = explicitRef ?? (credentialEnv === undefined ? persistedRef : undefined);
  const allowedHosts: string[] = args.jev_allowed_hosts.length > 0
    ? [...args.jev_allowed_hosts]
    : persistedHost === null
      ? []
      : [persistedHost];
  if (credentialEnv === undefined && credentialRef === undefined && allowedHosts.length === 0) {
    return undefined;
  }
  if (
    credentialEnv !== undefined &&
    (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(credentialEnv) || credentialRef === undefined)
  ) {
    return undefined;
  }
  const credentials =
    credentialRef === undefined
      ? undefined
      : {
          async resolve(reference: string): Promise<{ authorization_header: string } | null> {
            // Accept the explicit `--jev-credential-ref`, a persisted
            // `env:<NAME>` reference and the key file written by
            // `setup jev --jev-key-stdin`.
            let value: string | null = null;
            if (reference === credentialRef && credentialEnv !== undefined) {
              const fromEnv = env[credentialEnv];
              value = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : null;
            } else if (reference.startsWith("env:")) {
              const envName = reference.slice("env:".length);
              if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(envName)) {
                const fromEnv = env[envName];
                value = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : null;
              }
            } else if (reference === JEV_CREDENTIAL_REF || reference === "secret:jev") {
              value = await readJevSecret(args.home);
            }
            if (value === null) return null;
            return {
              authorization_header: normalizeJevAuthorizationHeader(value)
            };
          }
        };
  const http = {
    async request(input: {
      readonly url: string;
      readonly method: "POST";
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Uint8Array;
      readonly signal: AbortSignal;
    }): Promise<{ status: number; body: Uint8Array }> {
      const response = await fetch(input.url, {
        method: input.method,
        headers: input.headers,
        body: input.body,
        signal: input.signal
      });
      return {
        status: response.status,
        body: new Uint8Array(await response.arrayBuffer())
      };
    }
  };
  return {
    ...(credentials === undefined ? {} : { credentials }),
    http,
    allowed_hosts: allowedHosts,
    // `setup jev` running against this server adds the endpoint it just
    // persisted; the guarded transport then re-composes on the next dispatch
    // instead of requiring a restart.
    authorize_endpoint: (host: string): void => {
      const normalized = host.toLowerCase();
      if (normalized.length === 0) return;
      if (!allowedHosts.includes(normalized)) allowedHosts.push(normalized);
    }
  };
}

type ConfigReloadAutotune = Pick<
  PersistedConfigCompositionOptions,
  "selected" | "reload_sources"
>;

/**
 * Maps the explicit serve triple to the persisted composition inputs. The
 * selected host is only a filter: the approved root, capability binding and
 * model still come from persisted state and the host registry. Without the
 * complete triple no source is supplied and the default resolver stays off.
 */
export function createConfigReloadAutotune(
  args: ServeArguments
): ConfigReloadAutotune | undefined {
  const host = args.config_reload_host;
  const executable = args.config_reload_executable;
  const workspace = args.config_reload_workspace;
  if (host === undefined || executable === undefined || workspace === undefined) {
    return undefined;
  }
  return {
    selected: { host_id: host },
    reload_sources: {
      [host]: { native_executable: executable, workspace }
    }
  };
}

interface ServeProcessResult {
  readonly exit_code: number;
}

/** Runs the kernel until a signal arrives. */
export async function runServe(argv: readonly string[], env: { readonly [key: string]: string | undefined }): Promise<ServeProcessResult> {
  const parsed = parseServeArguments(argv, env);
  if (!parsed.ok) {
    writeStderr(JSON.stringify(parsed.error));
    return { exit_code: 2 };
  }
  // The shutdown signal handler is armed before the bootstrap so a signal
  // that lands during the startup window still takes the documented exit
  // path instead of the default OS action (terminate by signal).
  const pending: { resolve: (code: number) => void } = { resolve: () => undefined };
  const earlyExit = new Promise<number>((resolvePromise) => {
    pending.resolve = resolvePromise;
  });
  let bootstrapped: Awaited<ReturnType<typeof bootstrapKernel>> | null = null;
  let exitRequested = false;
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  const onSignal = (code: number): void => {
    exitRequested = true;
    if (idleTimer !== null) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (bootstrapped !== null && bootstrapped.ok) {
      void bootstrapped.shutdown().then(
        () => pending.resolve(code),
        () => pending.resolve(code)
      );
      return;
    }
    pending.resolve(code);
  };
  process.once("SIGTERM", () => {
    onSignal(0);
  });
  process.once("SIGINT", () => {
    onSignal(130);
  });

  // A home provisioned by `setup jev` carries the endpoint and the
  // `secret:jev` reference in the persisted profile; serve needs neither a
  // credential flag nor an allowed-host flag to use it.
  const persistedJev = await readPersistedJevProfile(parsed.value.home);
  const jevInjection = createJevTransportInjection(parsed.value, env, persistedJev);
  // A configured credential environment variable is part of the startup
  // contract: an absent value means Jev cannot dispatch, so the startup summary
  // must say blocked instead of composing a transport that fails on first use.
  const jevCredentialEnv = parsed.value.jev_credential_env;
  const keyState = await readJevSecretState(parsed.value.home);
  const keyMissing =
    persistedJev !== null &&
    persistedJev.credential_ref === JEV_CREDENTIAL_REF &&
    keyState.status !== "present";
  const keyPermissionIssue =
    persistedJev?.credential_ref === JEV_CREDENTIAL_REF && keyState.status === "permissions";
  // A persisted `env:<NAME>` reference is as binding as an explicit flag: if
  // the process does not carry NAME, every dispatch fails on first use.
  const persistedEnvName =
    persistedJev !== null && persistedJev.credential_ref.startsWith("env:")
      ? persistedJev.credential_ref.slice("env:".length)
      : null;
  const persistedEnvMissing =
    persistedEnvName !== null &&
    /^[A-Za-z_][A-Za-z0-9_]*$/u.test(persistedEnvName) &&
    (env[persistedEnvName] ?? "").length === 0;
  const persistedEndpointIssue = persistedJevEndpointProblem(persistedJev);
  const jevCredentialAbsent =
    jevCredentialMissing(parsed.value, env) || keyMissing || persistedEnvMissing;
  const credentialEnvDisplay = jevCredentialEnv ?? persistedEnvName ?? "";
  const jevNotConfigured = persistedJev === null &&
    parsed.value.jev_credential_env === undefined &&
    parsed.value.jev_credential_ref === undefined;
  const configAutotune = createConfigReloadAutotune(parsed.value);
  bootstrapped = await bootstrapKernel({
    home: parsed.value.home,
    product_version: PRODUCT_VERSION,
    ...(parsed.value.generation_binding_key === undefined ? {} : {
      native_review_generation: {
        binding_key: parsed.value.generation_binding_key,
        ...(parsed.value.generation_executable === undefined ? {} : { executable: parsed.value.generation_executable })
      }
    }),
    ...(configAutotune === undefined ? {} : { config_autotune: configAutotune }),
    ...(jevInjection === undefined ? {} : { jev_transport_composition: jevInjection }),
    online_pipeline_on_error: (error) => {
      writeStderr(JSON.stringify({
        level: "warn",
        message: "kernel.online_pipeline_error",
        code: error.code,
        stage: error.stage,
        details: error.details
      }));
    }
  });
  const started = bootstrapped;
  if (!started.ok) {
    writeStderr(JSON.stringify(started.error));
    return { exit_code: started.exit_code };
  }
  if (exitRequested) {
    await started.shutdown();
    return { exit_code: 0 };
  }
  if (started.missing_methods.length > 0) {
    writeStderr(
      JSON.stringify({
        level: "warn",
        message: "kernel.domain_services_unwired",
        methods: started.missing_methods,
        sqlite_version: started.sqlite_version
      })
    );
  }
  if (started.unavailable_methods.length > 0) {
    writeStderr(
      JSON.stringify({
        level: "warn",
        message: "kernel.domain_services_unavailable",
        methods: started.unavailable_methods,
        sqlite_version: started.sqlite_version
      })
    );
  }
  if (started.online_pipeline.status === "not_composed") {
    writeStderr(
      JSON.stringify({
        level: "warn",
        message: "kernel.online_pipeline_not_composed",
        reason: started.online_pipeline.reason,
        detail: started.online_pipeline.detail,
        sqlite_version: started.sqlite_version
      })
    );
  }
  if (jevCredentialAbsent) {
    writeStderr(
      JSON.stringify({
        level: "warn",
        message: "kernel.jev_transport_blocked",
        reason: "credential_env_missing",
        detail:
          `The configured credential environment variable ${credentialEnvDisplay} is unset or empty; ` +
          "Jev dispatch stays blocked until the host process receives it.",
        error_code: null,
        sqlite_version: started.sqlite_version
      })
    );
  } else if (started.jev_transport.status === "blocked") {
    writeStderr(
      JSON.stringify({
        level: "warn",
        message: "kernel.jev_transport_blocked",
        reason: started.jev_transport.reason,
        detail: started.jev_transport.detail,
        error_code: started.jev_transport.error?.code ?? null,
        sqlite_version: started.sqlite_version
      })
    );
  }
  if (started.config_autotune.status === "blocked") {
    writeStderr(JSON.stringify({
      level: "warn",
      message: "kernel.config_autotune_blocked",
      error_code: started.config_autotune.error.code,
      sqlite_version: started.sqlite_version
    }));
  }
  if (started.review_generation.status === "disabled") {
    writeStderr(
      JSON.stringify({
        level: "warn",
        message: "kernel.review_generation_disabled",
        reason: started.review_generation.reason,
        detail: started.review_generation.detail,
        sqlite_version: started.sqlite_version
      })
    );
  }
  // One startup summary the user can read without inspecting the home. Each
  // entry names the capability state and the next action; it never prints a
  // credential value.
  const nextSteps: string[] = [];
  const jevState = jevNotConfigured
    ? "not_configured"
    : jevCredentialAbsent || persistedEndpointIssue !== null || started.jev_transport.status === "blocked"
      ? "blocked"
      : "ready";
  if (jevNotConfigured) {
    nextSteps.push(
      "配置 Jev：evolve setup jev --jev-endpoint <url> --jev-model <id> --jev-key-stdin，或在宿主里执行 /evoplug jev"
    );
  } else if (persistedEndpointIssue !== null) {
    nextSteps.push(
      "持久化的 Jev endpoint 不能直接拼接：重新运行 evolve setup jev --jev-endpoint <url> --jev-model <id> 覆盖它"
    );
  } else if (jevCredentialAbsent) {
    nextSteps.push(
      keyPermissionIssue
        ? jevSecretPermissionHint(parsed.value.home)
        : keyMissing
          ? "补充 Jev key：evolve setup jev --jev-endpoint <url> --jev-model <id> --jev-key-stdin，或在宿主里执行 /evoplug jev"
          : `设置环境变量 ${credentialEnvDisplay}（当前为空），或用 evolve setup jev 写入 key 文件`
    );
  } else if (jevState === "blocked") {
    nextSteps.push("配置 Jev：evolve setup jev --jev-endpoint <url> --jev-model <id> --jev-key-stdin");
  }
  const generationState = started.review_generation.status === "enabled" ? "ready" : "blocked";
  if (generationState === "blocked") {
    nextSteps.push("配置生成：evolve setup <host>（attach 时自动绑定宿主凭据），或 evolve configure generation --host <host>");
  }
  // The confirmation line reports the persisted `human_interaction_attested`
  // capability, not the presence of a dialog channel (closure design appendix
  // C). A mounted confirmer alone is never evidence that a human confirmed.
  const confirmationRecords = started.capability_status.filter(
    (entry) => entry.capability === "human_interaction_attested"
  );
  const confirmedEntry = confirmationRecords.find((entry) => entry.status === "verified");
  const confirmationState =
    confirmedEntry !== undefined
      ? "verified"
      : confirmationRecords[0]?.status === "failed"
        ? "failed"
        : "unknown";
  const confirmationDetail =
    confirmationState === "verified"
      ? "human_interaction_attested"
      : confirmationState === "unknown"
        ? "human_interaction_attested_not_established"
        : "confirmation_probe_failed";
  if (confirmationState !== "verified") {
    nextSteps.push("真人确认：在宿主的交互会话中完成一次确认，attach 后首个会话会询问");
  }
  writeStderr(
    JSON.stringify({
      level: "info",
      message: "kernel.capability_status",
      jev: {
        state: jevState,
        detail: jevNotConfigured
          ? "not_configured"
          : persistedEndpointIssue ?? (jevCredentialAbsent
            ? (keyPermissionIssue
                ? "key_file_permissions"
                : keyMissing
                  ? "secret_missing"
                  : "credential_env_missing")
            : started.jev_transport.status === "blocked"
              ? started.jev_transport.reason
              : started.jev_transport.status)
      },
      generation: {
        state: generationState,
        detail: started.review_generation.status === "enabled" ? "enabled" : started.review_generation.reason
      },
      confirmation: { state: confirmationState, detail: confirmationDetail },
      next_steps: nextSteps,
      sqlite_version: started.sqlite_version
    })
  );
  if (parsed.value.idle_exit_ms !== undefined) {
    const idleExitMs = parsed.value.idle_exit_ms;
    let idleSince = Date.now();
    const interval = Math.max(50, Math.min(1_000, Math.floor(idleExitMs / 4)));
    idleTimer = setInterval(() => {
      let idle = false;
      try {
        idle = started.idle_status().idle;
      } catch {
        idle = false;
      }
      if (!idle) {
        idleSince = Date.now();
        return;
      }
      if (Date.now() - idleSince < idleExitMs) {
        return;
      }
      if (idleTimer !== null) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      writeStderr(JSON.stringify({
        level: "info",
        message: "kernel.idle_exit",
        idle_ms: idleExitMs
      }));
      void started.shutdown().then(
        () => pending.resolve(0),
        () => pending.resolve(0)
      );
    }, interval);
    idleTimer.unref();
  }
  const exitCode = await earlyExit;
  if (idleTimer !== null) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
  return { exit_code: exitCode };
}

export async function main(argv: readonly string[]): Promise<void> {
  const result = await runServe(argv, process.env);
  process.exitCode = result.exit_code;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  const argv = process.argv.slice(2);
  void main(argv[0] === "serve" ? argv.slice(1) : argv);
}
