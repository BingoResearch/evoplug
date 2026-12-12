/**
 * OpenCode TUI confirmation companion (closure design appendix O.1).
 *
 * OpenCode 2.1.4 splits the plugin surface in two: the server plugin runs in a
 * headless `serve --stdio` child and has no UI, while the TUI process exposes
 * `ctx.ui.dialog.confirm/select` and `ctx.keymap.layer` to a "V2" plugin whose
 * default export has an `id` and a `setup(ctx)` function. Attach therefore
 * installs a second, tiny plugin next to the server plugin and registers it in
 * `tui.json`.
 *
 * The TUI plugin never talks to the kernel. The server plugin owns the single
 * runtime poll/result channel and hands each confirmation prompt to the TUI
 * through a request/response file pair in this directory. The answer travels
 * back to the kernel through the server plugin's `reportResult`, so the proof
 * records `mechanism=opencode_tui_dialog` on the same channel as every other
 * runtime decision.
 *
 * The same plugin registers `/evoplug`. The command runs the `evolve` CLI in a
 * child process and shows the result in a toast; it never becomes a model
 * message. `jev` prompts for endpoint, model and key, and the key goes only to
 * the child's stdin (`--jev-key-stdin`), not through the request/response file
 * protocol and not into the session.
 *
 * The file must stay outside the server artifact root: the runtime verifies
 * that the artifact directory contains exactly the manifest's files.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { openCodeConfigRoot } from "./opencode-mirror.js";

/** Relative name of the TUI plugin directory below the OpenCode config root. */
export const OPENCODE_TUI_DIR_NAME = "evoplug-tui";

/** Entry file name inside the TUI plugin directory (`Zk` resolves `tui`). */
export const OPENCODE_TUI_ENTRY_NAME = "tui.js";

export interface OpenCodeTuiPaths {
  readonly base: string;
  readonly directory: string;
  readonly entry: string;
  readonly config: string;
}

/** Paths for one config space; `null` when the caller environment is unknown. */
export function openCodeTuiPaths(
  configSpace: string,
  env: Readonly<Record<string, string | undefined>>
): OpenCodeTuiPaths | null {
  let base: string | null = null;
  if (configSpace === "user") {
    // openCodeConfigRoot already returns the full OpenCode config directory,
    // including the `OPENCODE_CONFIG_DIR` override when present.
    base = openCodeConfigRoot(env);
  } else if (configSpace === "project") {
    base = join(process.cwd(), ".opencode");
  }
  if (base === null) return null;
  const directory = join(base, OPENCODE_TUI_DIR_NAME);
  return {
    base,
    directory,
    entry: join(directory, OPENCODE_TUI_ENTRY_NAME),
    config: join(base, "tui.json")
  };
}

/**
 * The V2 TUI plugin. Watches its own directory for `.evoplug-request-*.json`
 * and answers one dialog at a time. Answers are written atomically with
 * `wx`, so two TUI windows cannot both claim a request.
 *
 * `/evoplug` is registered through the same `keymap.layer` mechanism the
 * built-in `/btw` plugin uses. Command output goes to `ui.toast` (or a dialog
 * fallback), so it is host UI, not a user message.
 */
const TUI_PLUGIN_SOURCE = String.raw`import { readdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REQUEST = /^\.evoplug-request-([A-Za-z0-9-]+)\.json$/;
const HEARTBEAT = ".evoplug-tui-heartbeat.json";
const GENERATION_CHILD = process.env.EVOPLUG_GENERATION_CHILD === "1";
const answered = new Set();
const queue = [];
let draining = false;
let timer = null;
let heartbeatTimer = null;

function beat() {
  try {
    writeFileSync(join(here, HEARTBEAT), JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
  } catch {
    // A missing heartbeat only makes the session look dead; it is never faked.
  }
}

function responsePath(id) {
  return join(here, ".evoplug-response-" + id + ".json");
}

function settle(id, answer) {
  const target = responsePath(id);
  try {
    writeFileSync(target, JSON.stringify({ request_id: id, answer }), { flag: "wx", mode: 0o600 });
  } catch {
    // Another window already answered, or the server plugin timed out.
  }
  try {
    unlinkSync(join(here, ".evoplug-request-" + id + ".json"));
  } catch {
    // The server plugin cleans up on timeout.
  }
}

async function ask(ctx, request) {
  if (request.kind === "confirm") {
    const answer = await ctx.ui.dialog.confirm({ title: request.title, message: request.message });
    return answer === true ? "confirmed" : answer === false ? "not_confirmed" : "unknown";
  }
  if (request.kind === "select") {
    const options = Array.isArray(request.options) ? request.options : [];
    const answer = await ctx.ui.dialog.select({
      title: request.title,
      options: options.map((entry) => ({
        title: typeof entry.label === "string" ? entry.label : String(entry.value),
        value: entry.value,
        ...(typeof entry.description === "string" ? { description: entry.description } : {})
      }))
    });
    const value =
      answer !== null && typeof answer === "object" && "value" in answer
        ? answer.value
        : answer;
    return typeof value === "string" ? value : "unknown";
  }
  return "unsupported";
}

async function drain(ctx) {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift();
      if (!job) break;
      if (job.request.kind === "notify") {
        show(ctx, typeof job.request.title === "string" ? job.request.title : "EvoPlug", typeof job.request.message === "string" ? job.request.message : "");
        try {
          unlinkSync(join(here, ".evoplug-request-" + job.id + ".json"));
        } catch {
          // Already removed.
        }
        continue;
      }
      let answer = "unknown";
      try {
        answer = await ask(ctx, job.request);
      } catch {
        answer = "unknown";
      }
      settle(job.id, answer);
    }
  } finally {
    draining = false;
  }
}

/* ------------------------------------------------------------------ */
/* /evoplug command                                                    */
/* ------------------------------------------------------------------ */

function clip(text, limit) {
  return text.length <= limit ? text : text.slice(0, limit) + "\n…";
}

function scrub(text, secret) {
  let output = String(text);
  if (typeof secret === "string" && secret.length > 0) {
    output = output.split(secret).join("[redacted]");
  }
  return output.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]").replace(/\boc_[s]k_[A-Za-z0-9_-]{8,}/g, "[redacted]");
}

function show(ctx, title, message, variant) {
  const text = clip(String(message), 3500);
  try {
    if (ctx.ui && ctx.ui.toast && typeof ctx.ui.toast.show === "function") {
      ctx.ui.toast.show({ title: title, message: text, variant: variant || "info", duration: 10000 });
      return;
    }
  } catch {
    // Fall through to the dialog surface.
  }
  try {
    if (ctx.ui && ctx.ui.dialog && typeof ctx.ui.dialog.confirm === "function") {
      void ctx.ui.dialog.confirm({ title: title, message: text });
    }
  } catch {
    // No display surface; the command still executed.
  }
}

function readRuntimeConfig() {
  const roots = [join(here, "..", "plugin"), join(here, "..", "plugins")];
  for (const root of roots) {
    const candidates = [join(root, "evoplug.runtime", "config.json"), join(root, "config.json")];
    for (const path of candidates) {
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (parsed !== null && typeof parsed === "object" && parsed.ipc && parsed.cli) {
          return parsed;
        }
      } catch {
        // Try the next layout.
      }
    }
  }
  return null;
}

function runCli(config, args, options) {
  const cli = config.cli;
  if (cli === null || typeof cli !== "object" || !Array.isArray(cli.argv) || cli.argv.length === 0) {
    return Promise.resolve({ ok: false, stdout: "", stderr: "CLI 未配置", timed_out: false });
  }
  const argv = cli.argv.slice(1).concat(args, ["--home", config.ipc.evoplug_home]);
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer = null;
    let child = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(cli.argv[0], argv, { stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ ok: false, stdout: "", stderr: "spawn_failed", timed_out: false });
      return;
    }
    const timeoutMs = options && options.timeout_ms ? options.timeout_ms : 30000;
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", () => finish({ ok: false, stdout: "", stderr: "spawn_failed", timed_out: false }));
    child.once("close", (code) => {
      const secret = options && options.secret ? options.secret : undefined;
      finish({
        ok: !timedOut && code === 0,
        stdout: scrub(stdout, secret),
        stderr: scrub(stderr, secret),
        timed_out: timedOut
      });
    });
    child.stdin.on("error", () => { /* close reports the outcome */ });
    if (options && typeof options.stdin_text === "string") {
      child.stdin.end(options.stdin_text);
    } else {
      child.stdin.end();
    }
  });
}

function parseCli(result) {
  try {
    const parsed = JSON.parse(result.stdout.trim());
    if (parsed !== null && typeof parsed === "object" && typeof parsed.ok === "boolean") {
      return parsed;
    }
  } catch {
    // Not JSON.
  }
  return null;
}

function failureText(result) {
  const parsed = parseCli(result);
  if (parsed !== null && parsed.ok === false) {
    const reason = parsed.diagnostic && parsed.diagnostic.reason ? parsed.diagnostic.reason : parsed.error && parsed.error.code ? parsed.error.code : "命令失败";
    return "EvoPlug: " + reason;
  }
  if (result.timed_out) return "EvoPlug: 命令超时";
  const detail = String(result.stderr || result.stdout || "").trim();
  return detail.length === 0 ? "EvoPlug: 命令失败" : "EvoPlug: " + clip(detail, 1000);
}

function formatCandidates(parsed) {
  const value = parsed !== null && parsed.ok === true ? parsed.result : null;
  const candidates = value !== null && typeof value === "object" && Array.isArray(value.candidates) ? value.candidates : null;
  if (candidates === null) return "待确认候选: 读取失败";
  if (candidates.length === 0) return "待确认候选: 0";
  const lines = ["待确认候选: " + candidates.length];
  for (let index = 0; index < candidates.length && index < 5; index += 1) {
    const candidate = candidates[index];
    const id = candidate && typeof candidate.id === "string" ? candidate.id : "?";
    const name = candidate && typeof candidate.name === "string" ? candidate.name : id;
    lines.push("  " + id + "  " + name);
  }
  if (candidates.length > 5) lines.push("  …还有 " + (candidates.length - 5) + " 条");
  lines.push("使用 /evoplug ask <id> 安排下一次会话询问。");
  return lines.join("\n");
}

async function statusText(config) {
  const lines = ["EvoPlug"];
  const jev = await runCli(config, ["configure", "show", "--json"]);
  const parsedJev = parseCli(jev);
  const remote = parsedJev !== null && parsedJev.ok === true && parsedJev.result && parsedJev.result.remote_inference ? parsedJev.result.remote_inference : null;
  if (remote !== null && remote.enabled === true) {
    lines.push("Jev: 已配置" + (typeof remote.model === "string" ? " (" + remote.model + ")" : ""));
  } else {
    lines.push("Jev: 未配置；终端运行 bin/evolve setup jev，或输入 /evoplug jev");
  }
  const pending = await runCli(config, ["skills", "pending", "--json"]);
  lines.push(formatCandidates(pending.ok ? parseCli(pending) : null));
  return lines.join("\n");
}

async function pendingText(config) {
  const result = await runCli(config, ["skills", "pending", "--json"]);
  return result.ok ? formatCandidates(parseCli(result)) : failureText(result);
}

async function askText(config, words) {
  const id = words.length > 0 ? words[0] : "";
  if (id.length === 0) return "用法: /evoplug ask <id>";
  const result = await runCli(config, ["skills", "ask", id, "--json"]);
  return result.ok ? "已安排候选 " + id + " 在下一次会话开始时询问。" : failureText(result);
}

const JEV_HINT = [
  "Jev 凭据只能在终端配置（斜杠命令内容会进入模型上下文）：",
  "  bin/evolve setup jev --jev-endpoint <URL> --jev-model <MODEL> --jev-key-stdin",
  "key 从标准输入读取，不进入 argv、日志、会话或模型上下文。"
].join("\n");

function validEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

async function provisionJev(ctx, config) {
  const endpoint = await ctx.ui.dialog.prompt({ title: "Jev endpoint", placeholder: "https://host/v1/chat/completions" });
  if (typeof endpoint !== "string" || endpoint.trim().length === 0) return "已取消。";
  if (!validEndpoint(endpoint.trim())) return "Jev endpoint 必须是 http(s) URL。";
  const model = await ctx.ui.dialog.prompt({ title: "Jev model", placeholder: "openai/gpt-4.1-nano" });
  if (typeof model !== "string" || model.trim().length === 0) return "已取消。";
  const key = await ctx.ui.dialog.prompt({
    title: "Jev API key（输入不掩码，注意周围屏幕）",
    placeholder: "sk-...",
    description: "key 只会通过标准输入交给 setup，不会进入 argv、日志或会话。"
  });
  if (typeof key !== "string" || key.trim().length === 0) return "已取消。";
  const result = await runCli(
    config,
    ["setup", "jev", "--jev-endpoint", endpoint.trim(), "--jev-model", model.trim(), "--jev-key-stdin"],
    { stdin_text: key.trim() + "\n", secret: key.trim(), timeout_ms: 120000 }
  );
  if (!result.ok) return failureText(result);
  return "Jev 已配置（" + model.trim() + "）。宿主下一次启动或重新加载后生效。";
}

async function runCommand(ctx, args) {
  const config = readRuntimeConfig();
  if (config === null) {
    show(ctx, "EvoPlug", "运行时配置不可用，请重新运行 bin/evolve setup。", "error");
    return;
  }
  // OpenCode hands the whole slash line to the run callback; strip the command
  // token so /evoplug, /evoplug pending and a palette selection route alike.
  let line = String(args || "").trim();
  if (line === "/evoplug") {
    line = "";
  } else if (line.startsWith("/evoplug ")) {
    line = line.slice("/evoplug ".length).trim();
  }
  const words = line.split(/\s+/).filter((word) => word.length > 0);
  const head = words.length > 0 ? words[0] : "";
  if (head === "jev") {
    show(ctx, "EvoPlug", await provisionJev(ctx, config));
    return;
  }
  if (head === "" || head === "status") {
    show(ctx, "EvoPlug", await statusText(config));
    return;
  }
  if (head === "pending") {
    show(ctx, "EvoPlug", await pendingText(config));
    return;
  }
  if (head === "ask") {
    show(ctx, "EvoPlug", await askText(config, words.slice(1)));
    return;
  }
  if (head === "help" || head === "-h" || head === "--help") {
    show(ctx, "EvoPlug", "用法: /evoplug [status|pending|ask <id>|jev]");
    return;
  }
  show(ctx, "EvoPlug", "未知子命令: " + head + "\n用法: /evoplug [status|pending|ask <id>|jev]", "warning");
}

// The TUI process owns the session lease. Writing the first heartbeat at module
// load lets the server plugin bind the right pid instead of waiting for setup,
// which can run after the server plugin in a TUI-managed service. A generation
// child must not claim the lease or register anything.
if (!GENERATION_CHILD) beat();

export default {
  id: "evoplug-tui-confirm",
  async setup(ctx) {
    if (GENERATION_CHILD) return;
    if (ctx === null || typeof ctx !== "object") return;
    if (!ctx.ui || !ctx.ui.dialog || typeof ctx.ui.dialog.confirm !== "function") return;
    beat();
    if (ctx.keymap && typeof ctx.keymap.layer === "function" && ctx.ui.slot && typeof ctx.ui.slot === "function") {
      ctx.ui.slot({
        append: "app",
        render: () => ctx.keymap.layer(() => ({
          mode: "global",
          commands: [{
            id: "evoplug.command",
            title: "EvoPlug",
            description: "待确认候选、ask 与 Jev 配置",
            group: "EvoPlug",
            palette: true,
            slash: { name: "evoplug", arguments: true },
            run: (args) => runCommand(ctx, args)
          }]
        }))
      });
    }
    heartbeatTimer = setInterval(beat, 5000);
    timer = setInterval(() => {
      let names = [];
      try {
        names = readdirSync(here);
      } catch {
        return;
      }
      for (const name of names) {
        const match = REQUEST.exec(name);
        if (match === null || answered.has(match[1])) continue;
        answered.add(match[1]);
        let request;
        try {
          request = JSON.parse(readFileSync(join(here, name), "utf8"));
        } catch {
          continue;
        }
        if (
          request === null ||
          typeof request !== "object" ||
          typeof request.request_id !== "string"
        ) {
          continue;
        }
        if (typeof request.deadline_at === "number" && Date.now() >= request.deadline_at) {
          settle(match[1], "unknown");
          continue;
        }
        queue.push({ id: match[1], request });
      }
      void drain(ctx);
    }, 150);
    return () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      try {
        unlinkSync(join(here, HEARTBEAT));
      } catch {
        // Already removed.
      }
    };
  }
};
`;

/**
 * Installs the TUI plugin file and adds its directory to `tui.json`.
 *
 * `tui.json` is the user's file: every key except `plugin` is preserved byte
 * for byte at the JSON value level, and an unparseable file is left untouched
 * instead of being replaced. A failure is reported to attach so the user sees
 * that native confirmation is unavailable rather than a silent degradation.
 */
export function installOpenCodeTuiPlugin(
  configSpace: string,
  env: Readonly<Record<string, string | undefined>>
): { readonly ok: boolean; readonly path?: string; readonly reason?: string } {
  const paths = openCodeTuiPaths(configSpace, env);
  if (paths === null) {
    return { ok: false, reason: "config_root_unknown" };
  }
  try {
    mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
    writeFileSync(paths.entry, TUI_PLUGIN_SOURCE, { mode: 0o644 });
    chmodSync(paths.entry, 0o644);
  } catch (error) {
    return { ok: false, reason: `tui_plugin_write_failed:${error instanceof Error ? error.message : String(error)}` };
  }
  let document: Record<string, unknown> = {};
  if (existsSync(paths.config)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.config, "utf8")) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: "tui_config_not_object" };
      }
      document = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "tui_config_invalid_json" };
    }
  }
  const plugin = Array.isArray(document["plugin"]) ? [...(document["plugin"] as unknown[])] : [];
  const entry = paths.directory;
  const present = plugin.some((value) => value === entry);
  if (!present) {
    plugin.push(entry);
    document["plugin"] = plugin;
    try {
      writeFileSync(paths.config, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o644 });
    } catch (error) {
      return { ok: false, reason: `tui_config_write_failed:${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { ok: true, path: paths.directory };
}

/** Removes the entry added by attach, then the companion directory. */
export function removeOpenCodeTuiPlugin(
  configSpace: string,
  env: Readonly<Record<string, string | undefined>>
): void {
  const paths = openCodeTuiPaths(configSpace, env);
  if (paths === null) return;
  try {
    if (existsSync(paths.config)) {
      const parsed = JSON.parse(readFileSync(paths.config, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const document = parsed as Record<string, unknown>;
        const plugin = document["plugin"];
        if (Array.isArray(plugin)) {
          const next = plugin.filter((value) => value !== paths.directory);
          if (next.length !== plugin.length) {
            document["plugin"] = next;
            writeFileSync(paths.config, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o644 });
          }
        }
      }
    }
  } catch {
    // Outside our ownership; leave the user's file untouched.
  }
  rmSync(paths.directory, { recursive: true, force: true });
}

/** True when the installed TUI companion can render dialogs. */
export function openCodeTuiInstalled(
  configSpace: string,
  env: Readonly<Record<string, string | undefined>>
): boolean {
  const paths = openCodeTuiPaths(configSpace, env);
  return paths !== null && existsSync(paths.entry);
}
