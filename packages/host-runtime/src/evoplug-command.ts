/**
 * `/evoplug` command shared by every host that can run a local command.
 *
 * The command never carries a credential in argv. Jev provisioning passes the
 * key on the child's stdin (`--jev-key-stdin`), and every returned string is
 * scrubbed of the key before it can reach a host dialog, a log, the session or
 * the model context.
 *
 * `status`, `pending`, `jev` and `help` are read-only. `ask` is the one write:
 * it schedules a pending candidate for the next session start and therefore
 * changes product state. The accepted grammar is closed; there is no
 * pass-through to the `evolve` CLI, so an unknown word or an extra argument
 * becomes a usage message instead of another CLI invocation.
 */

import { spawn, type ChildProcess } from "node:child_process";

import type { HostRuntimeConfig } from "./artifact.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const SETUP_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_CHARS = 1_048_576;
const MAX_DISPLAY_CHARS = 4_000;

/** Set in tests to replace the attach-written `cli.argv`. */
export const EVOPLUG_CLI_ARGV_ENV = "EVOPLUG_CLI_ARGV";
/** Set in tests / dev builds to point at `apps/cli/dist/main.js`. */
export const EVOPLUG_CLI_MAIN_ENV = "EVOPLUG_CLI_MAIN";

export interface EvoplugCliResult {
  readonly ok: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timed_out: boolean;
}

export interface EvoplugCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeout_ms?: number;
  /** Written to the child's stdin and then closed; never echoed. */
  readonly stdin_text?: string;
  /** Secret scrubbed from the captured output. */
  readonly secret?: string;
  readonly spawn_process?: typeof spawn;
}

export interface EvoplugCommandUi {
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface EvoplugCommandOptions {
  readonly config: HostRuntimeConfig;
  readonly ui: EvoplugCommandUi;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: (argv: readonly string[], options?: EvoplugCliOptions) => Promise<EvoplugCliResult>;
}

interface CliJsonResult {
  readonly ok: boolean;
  readonly result: unknown;
  readonly reason: string | null;
  readonly code: string | null;
}

interface EvoplugUsage {
  readonly text: string;
}

const USAGE: EvoplugUsage = {
  text: [
    "EvoPlug 命令（status/pending/jev/help 只读；ask 会写入下一次会话的询问安排）:",
    "  /evoplug              查看 Jev 状态与待确认候选",
    "  /evoplug pending      列出待确认候选",
    "  /evoplug ask <id>     登记候选在下一次会话开始时询问（会写入状态）",
    "  /evoplug jev          配置 Jev 端点、模型与 key"
  ].join("\n")
};

/**
 * A candidate id this command will forward to the CLI. The id is passed as a
 * distinct argv element (never through a shell), and this check also rejects
 * anything that could be parsed as an option or that smuggles whitespace.
 */
const SAFE_COMMAND_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;
const SAFE_DISPLAY_WORD = /^[A-Za-z0-9:_-]{1,64}$/u;

/** Static, argument-free subcommands; any extra word is rejected. */
const NO_ARGUMENT_SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "pending", "jev"]);

export interface EvoplugCommandRequest {
  readonly kind: "run";
  readonly argv: readonly string[];
}

export interface EvoplugCommandReply {
  readonly kind: "reply";
  readonly text: string;
}

export type EvoplugCommandParse = EvoplugCommandRequest | EvoplugCommandReply;

/**
 * Normalizes argv to command words without joining and re-splitting an
 * already-tokenized command. A shell that quoted the whole carrier passes one
 * element (split on whitespace); a shell that split normally passes one
 * element per word, and an element that still embeds whitespace is rejected
 * instead of being re-interpreted.
 */
function commandWords(argv: readonly string[]): string[] | null {
  const present = argv.filter((value) => value.length > 0);
  if (present.length === 1) {
    return present[0]!.trim().split(/\s+/u).filter((word) => word.length > 0);
  }
  return present.some((value) => /\s/u.test(value)) ? null : present;
}

function usageReply(detail: string): EvoplugCommandReply {
  return { kind: "reply", text: `${USAGE.text}\n\n${detail}` };
}

function noArgumentsReply(head: string): EvoplugCommandReply {
  return usageReply(`/evoplug ${head} 不接受额外参数。`);
}

/**
 * Parses the closed `/evoplug` grammar. Never forwards unknown words: the
 * reply is a usage text, not a CLI invocation.
 */
export function parseEvoplugCommandArgv(argv: readonly string[]): EvoplugCommandParse {
  const words = commandWords(argv);
  if (words === null) {
    return usageReply("参数不合法：一次只能执行一个子命令，且参数内不能包含空白。");
  }
  const head = words[0] ?? "";
  if (head === "") return { kind: "run", argv: ["status"] };
  if (head === "status") {
    return words.length === 1
      ? { kind: "run", argv: ["status"] }
      : noArgumentsReply(head);
  }
  if (NO_ARGUMENT_SUBCOMMANDS.has(head)) {
    return words.length === 1
      ? { kind: "run", argv: [head] }
      : noArgumentsReply(head);
  }
  if (head === "help" || head === "-h" || head === "--help") {
    return words.length === 1
      ? { kind: "run", argv: ["help"] }
      : noArgumentsReply(head);
  }
  if (head === "ask") {
    if (words.length !== 2) {
      return usageReply("用法: /evoplug ask <id>（恰好一个候选 id）。");
    }
    const id = words[1]!;
    if (!SAFE_COMMAND_ID.test(id)) {
      return usageReply("候选 id 不合法：不能包含空白、前导 - 或 shell 元字符。");
    }
    return { kind: "run", argv: ["ask", id] };
  }
  return usageReply(
    `未知子命令: ${SAFE_DISPLAY_WORD.test(head) ? head : "参数不合法"}`
  );
}

/** `config.cli.argv`, then test overrides; null when attach wrote nothing usable. */
export function resolveEvoplugCliArgv(
  config: HostRuntimeConfig,
  env: NodeJS.ProcessEnv = process.env
): string[] | null {
  if (config.cli !== undefined && config.cli.argv.length > 0) {
    return [...config.cli.argv];
  }
  const inline = env[EVOPLUG_CLI_ARGV_ENV];
  if (inline !== undefined && inline.length > 0) {
    try {
      const parsed: unknown = JSON.parse(inline);
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((value) => typeof value === "string" && value.length > 0)
      ) {
        return parsed as string[];
      }
    } catch {
      // Fall through to the main-path override.
    }
  }
  const main = env[EVOPLUG_CLI_MAIN_ENV];
  if (main !== undefined && main.length > 0) {
    return [process.execPath, main];
  }
  return null;
}

function scrub(text: string, secret: string | undefined): string {
  let output = text;
  if (secret !== undefined && secret.length > 0) {
    output = output.split(secret).join("[redacted]");
  }
  return output
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "[redacted]")
    // Split the literal so the source itself never looks like an OpenCode key.
    .replace(/\boc_[s]k_[A-Za-z0-9_-]{8,}/gu, "[redacted]");
}

function clip(text: string, limit: number = MAX_DISPLAY_CHARS): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…`;
}

/**
 * Runs one `evolve` invocation with the CLI entry recorded by attach. Output
 * is captured (never inherited) so a credential the CLI might echo can be
 * scrubbed before it reaches the host.
 */
export async function runEvoplugCli(
  config: HostRuntimeConfig,
  argv: readonly string[],
  options: EvoplugCliOptions = {}
): Promise<EvoplugCliResult> {
  const spawnProcess = options.spawn_process ?? spawn;
  const env = options.env ?? process.env;
  const launch = resolveEvoplugCliArgv(config, env);
  if (launch === null) {
    return { ok: false, code: null, stdout: "", stderr: "evoplug CLI entry unavailable", timed_out: false };
  }
  const fullArgv = [...launch.slice(1), ...argv, "--home", config.ipc.evoplug_home];
  const command = launch[0] ?? "";
  return new Promise<EvoplugCliResult>((resolve) => {
    let child: ChildProcess | null = null;
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (result: EvoplugCliResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawnProcess(command, fullArgv, { stdio: ["pipe", "pipe", "pipe"], env });
    } catch {
      finish({ ok: false, code: null, stdout: "", stderr: "spawn_failed", timed_out: false });
      return;
    }
    const timeoutMs = options.timeout_ms ?? DEFAULT_COMMAND_TIMEOUT_MS;
    timer = setTimeout(() => {
      timedOut = true;
      child?.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_CAPTURE_CHARS) {
        overflow = true;
        child?.kill("SIGKILL");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > MAX_CAPTURE_CHARS) stderr = stderr.slice(0, MAX_CAPTURE_CHARS);
    });
    child.once("error", () => {
      finish({ ok: false, code: null, stdout: "", stderr: "spawn_failed", timed_out: false });
    });
    child.once("close", (code: number | null) => {
      const out = scrub(overflow ? stdout.slice(0, MAX_CAPTURE_CHARS) : stdout, options.secret);
      const err = scrub(stderr, options.secret);
      finish({
        ok: !timedOut && !overflow && code === 0,
        code,
        stdout: out,
        stderr: err,
        timed_out: timedOut
      });
    });
    if (child.stdin === null) {
      finish({ ok: false, code: null, stdout: "", stderr: "stdin_unavailable", timed_out: false });
      return;
    }
    child.stdin.on("error", () => {
      // The CLI can exit before reading; `close` reports the outcome.
    });
    if (options.stdin_text !== undefined) {
      child.stdin.end(options.stdin_text);
    } else {
      child.stdin.end();
    }
  });
}

function parseCliJson(result: EvoplugCliResult): CliJsonResult | null {
  const text = result.stdout.trim();
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const ok = record["ok"] === true;
  if (record["ok"] !== true && record["ok"] !== false) return null;
  const diagnostic = record["diagnostic"];
  const error = record["error"];
  return {
    ok,
    result: record["result"] ?? null,
    reason:
      diagnostic !== null && typeof diagnostic === "object" && !Array.isArray(diagnostic)
        ? typeof (diagnostic as Record<string, unknown>)["reason"] === "string"
          ? ((diagnostic as Record<string, unknown>)["reason"] as string)
          : null
        : null,
    code:
      error !== null && typeof error === "object" && !Array.isArray(error)
        ? typeof (error as Record<string, unknown>)["code"] === "string"
          ? ((error as Record<string, unknown>)["code"] as string)
          : null
        : null
  };
}

function failureText(result: EvoplugCliResult): string {
  const parsed = parseCliJson(result);
  if (parsed !== null && !parsed.ok) {
    const label = scrub(parsed.reason ?? parsed.code ?? "命令失败", undefined);
    return `EvoPlug: ${label}`;
  }
  if (result.timed_out) return "EvoPlug: 命令超时";
  const detail = scrub(result.stderr.trim() || result.stdout.trim(), undefined);
  return detail.length === 0 ? "EvoPlug: 命令失败" : `EvoPlug: ${clip(detail, 1_000)}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface PendingCandidate {
  readonly id: string;
  readonly name: string;
}

function pendingCandidates(value: unknown): PendingCandidate[] | null {
  const record = asRecord(value);
  if (record === null || !Array.isArray(record["candidates"])) return null;
  const output: PendingCandidate[] = [];
  for (const entry of record["candidates"]) {
    const candidate = asRecord(entry);
    if (candidate === null) continue;
    const id = candidate["id"];
    if (typeof id !== "string" || id.length === 0) continue;
    const name = typeof candidate["name"] === "string" ? candidate["name"] : id;
    output.push({ id, name });
  }
  return output;
}

interface JevStatus {
  readonly configured: boolean;
  readonly model: string | null;
  readonly endpoint: string | null;
}

function jevStatus(value: unknown): JevStatus {
  const config = asRecord(value);
  const remote = asRecord(config?.["remote_inference"]);
  if (remote === null || remote["enabled"] !== true) {
    return { configured: false, model: null, endpoint: null };
  }
  return {
    configured: true,
    model: typeof remote["model"] === "string" ? remote["model"] : null,
    endpoint: typeof remote["endpoint"] === "string" ? remote["endpoint"] : null
  };
}

function formatCandidates(candidates: readonly PendingCandidate[]): string {
  if (candidates.length === 0) return "待确认候选: 0";
  const lines = [`待确认候选: ${String(candidates.length)}`];
  for (const candidate of candidates.slice(0, 5)) {
    lines.push(`  ${candidate.id}  ${candidate.name}`);
  }
  if (candidates.length > 5) lines.push(`  …还有 ${String(candidates.length - 5)} 条`);
  lines.push("使用 /evoplug ask <id> 安排候选在下一次会话开始时询问。");
  return lines.join("\n");
}

async function statusText(
  _config: HostRuntimeConfig,
  run: (argv: readonly string[], options?: EvoplugCliOptions) => Promise<EvoplugCliResult>
): Promise<string> {
  const lines = ["EvoPlug"];
  const j = await run(["configure", "show", "--json"]);
  const parsedJev = parseCliJson(j);
  if (j.ok && parsedJev !== null) {
    const status = jevStatus(parsedJev.result);
    lines.push(
      status.configured
        ? `Jev: 已配置${status.model === null ? "" : ` (${status.model})`}`
        : "Jev: 未配置；在终端运行 bin/evolve setup jev，或输入 /evoplug jev"
    );
  } else {
    lines.push("Jev: 状态不可读（配置未初始化或 CLI 不可用）");
  }
  const p = await run(["skills", "pending", "--json"]);
  const parsedPending = parseCliJson(p);
  const candidates = p.ok && parsedPending !== null ? pendingCandidates(parsedPending.result) : null;
  lines.push(candidates === null ? "待确认候选: 读取失败" : formatCandidates(candidates));
  return lines.join("\n");
}

async function pendingText(
  _config: HostRuntimeConfig,
  run: (argv: readonly string[], options?: EvoplugCliOptions) => Promise<EvoplugCliResult>
): Promise<string> {
  const result = await run(["skills", "pending", "--json"]);
  if (!result.ok) return failureText(result);
  const parsed = parseCliJson(result);
  const candidates = parsed === null ? null : pendingCandidates(parsed.result);
  return candidates === null ? "待确认候选: 读取失败" : formatCandidates(candidates);
}

async function askText(
  _config: HostRuntimeConfig,
  args: readonly string[],
  run: (argv: readonly string[], options?: EvoplugCliOptions) => Promise<EvoplugCliResult>
): Promise<string> {
  const id = args[0];
  if (id === undefined || id.length === 0) return "用法: /evoplug ask <id>";
  const result = await run(["skills", "ask", id, "--json"]);
  if (!result.ok) return failureText(result);
  return `已登记候选 ${id} 将在下一次会话开始时询问（已写入询问安排）。`;
}

const JEV_TERMINAL_HINT = [
  "Jev 凭据只能在终端配置（斜杠命令内容会进入模型上下文）：",
  "  bin/evolve setup jev --jev-endpoint <URL> --jev-model <MODEL> --jev-key-stdin",
  "key 从标准输入读取，不进入 argv、日志、会话或模型上下文。"
].join("\n");

type EvoplugCommandRunner = (
  argv: readonly string[],
  options?: EvoplugCliOptions
) => Promise<EvoplugCliResult>;

async function dispatchEvoplugCommand(
  argv: readonly string[],
  config: HostRuntimeConfig,
  run: EvoplugCommandRunner
): Promise<string> {
  const head = argv[0] ?? "status";
  if (head === "status") return statusText(config, run);
  if (head === "pending") return pendingText(config, run);
  if (head === "ask") return askText(config, argv.slice(1), run);
  if (head === "jev") return JEV_TERMINAL_HINT;
  return USAGE.text;
}

/**
 * Runtime entrypoint for hosts whose command carrier already produced argv.
 * The arguments are validated as a closed grammar and never joined or passed
 * through to an arbitrary CLI subcommand. `parseEvoplugCommandArgv` is applied
 * before any child process is spawned.
 */
export async function runEvoplugCommandArgv(
  argv: readonly string[],
  config: HostRuntimeConfig,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly run?: EvoplugCommandRunner;
  } = {}
): Promise<string> {
  const parsed = parseEvoplugCommandArgv(argv);
  if (parsed.kind === "reply") return parsed.text;
  const run: EvoplugCommandRunner = options.run ?? ((command, runOptions) =>
    runEvoplugCli(config, command, { ...(options.env === undefined ? {} : { env: options.env }), ...runOptions }));
  return dispatchEvoplugCommand(parsed.argv, config, run);
}

/**
 * String form used by hosts that hand the whole slash-command tail over as
 * one value. It tokenizes once, then goes through the same closed grammar and
 * whitelist as `runEvoplugCommandArgv`.
 */
export async function runEvoplugCommandText(
  args: string,
  config: HostRuntimeConfig,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly run?: EvoplugCommandRunner;
  } = {}
): Promise<string> {
  return runEvoplugCommandArgv(
    args.trim().split(/\s+/u).filter((word) => word.length > 0),
    config,
    options
  );
}

function validateEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Interactive `/evoplug jev`. The key goes only to the child's stdin; the host
 * dialog itself has no mask option, so the title says the input is visible.
 */
async function provisionJev(options: EvoplugCommandOptions): Promise<string> {
  const { ui, config } = options;
  const run = options.run ?? ((argv, runOptions) => runEvoplugCli(config, argv, runOptions));
  const endpoint = await ui.input("Jev endpoint", "https://host/v1/chat/completions");
  if (endpoint === undefined || endpoint.trim().length === 0) return "已取消。";
  if (!validateEndpoint(endpoint.trim())) return "Jev endpoint 必须是 http(s) URL。";
  const model = await ui.input("Jev model", "openai/gpt-4.1-nano");
  if (model === undefined || model.trim().length === 0) return "已取消。";
  const key = await ui.input("Jev API key（输入内容不掩码，注意周围屏幕）", "sk-...");
  if (key === undefined || key.trim().length === 0) return "已取消。";
  const result = await run(
    [
      "setup",
      "jev",
      "--jev-endpoint",
      endpoint.trim(),
      "--jev-model",
      model.trim(),
      "--jev-key-stdin"
    ],
    {
      stdin_text: `${key.trim()}\n`,
      secret: key.trim(),
      timeout_ms: SETUP_TIMEOUT_MS
    }
  );
  if (!result.ok) return failureText(result);
  return `Jev 已配置（${model.trim()}）。新配置在宿主下一次启动或重新加载后生效。`;
}

/** `/evoplug` for hosts with a native command + dialog surface. */
export async function runEvoplugCommand(
  args: string,
  options: EvoplugCommandOptions
): Promise<void> {
  const words = args.trim().split(/\s+/u).filter((word) => word.length > 0);
  const head = words[0] ?? "";
  try {
    if (head === "jev") {
      options.ui.notify(await provisionJev(options));
      return;
    }
    const text = await runEvoplugCommandText(args, options.config, {
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.run === undefined ? {} : { run: options.run })
    });
    options.ui.notify(text);
  } catch {
    options.ui.notify("EvoPlug: 命令执行失败。", "error");
  }
}
