/**
 * `rsi.cli/1` result object (DD-FND-101).
 *
 * With `--json` stdout carries exactly one object: `command`, `ok` and either
 * `result` or `error`. Errors are also written to stderr as the bare
 * `ErrorEnvelope`. Human text is deliberately not a stable contract.
 */

import type { ErrorDiagnostic, ErrorEnvelope, JsonValue } from "@evoplug/core";
import { errorDiagnostic, toJsonValue } from "@evoplug/core";

const CLI_RESULT_SCHEMA_VERSION: "rsi.cli/1" = "rsi.cli/1";

export type CliJsonOutput =
  | {
      readonly schema_version: "rsi.cli/1";
      readonly command: string;
      readonly ok: true;
      readonly result: JsonValue;
    }
  | {
      readonly schema_version: "rsi.cli/1";
      readonly command: string;
      readonly ok: false;
      readonly error: ErrorEnvelope;
      /** Two-layer projection: category code, reason and the next action. */
      readonly diagnostic: ErrorDiagnostic;
    };

export function cliSuccess(command: string, result: JsonValue): CliJsonOutput {
  return { schema_version: CLI_RESULT_SCHEMA_VERSION, command, ok: true, result };
}

/**
 * A write that lost `kernel.lock` to a live process is actionable, not a
 * stale-read conflict: name the holder and how to stop it instead of telling
 * the user to re-read a version that will never change.
 */
function kernelLockDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (
    error.code !== "E_CONFLICT" ||
    error.details.kind !== "field" ||
    error.details.path !== "kernel.lock" ||
    !error.details.rule.startsWith("already_held")
  ) {
    return null;
  }
  const pid = /already_held:pid=(\d+)/u.exec(error.details.rule)?.[1];
  return {
    category_code: "E_CONFLICT",
    reason: "kernel_lock_held",
    next_action: pid === undefined
      ? "退出正在运行的宿主（宿主空闲后会自动结束内核），或结束占用 kernel.lock 的进程后重试"
      : `退出正在运行的宿主（宿主空闲后会自动结束内核），或执行 kill ${pid} 后重试`
  };
}

/**
 * An overlong Unix socket path is reported by the kernel before bind as the
 * registered field code `E_SCHEMA`. The category stays the taxonomy mapping
 * for that code (`E_INVALID`, not a fabricated conflict), so the next action
 * names the real fix: a shorter EVOPLUG_HOME.
 */
function socketPathDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (
    error.code !== "E_SCHEMA" ||
    error.details.kind !== "field" ||
    error.details.path !== "runtime/kernel.sock" ||
    !error.details.rule.startsWith("socket_path_too_long:")
  ) {
    return null;
  }
  const match = /socket_path_too_long:(\d+)\/(\d+)/u.exec(error.details.rule);
  const measured = match?.[1] === undefined ? "" : `（当前 ${match[1]} 字节，平台上限 ${match[2]} 字节）`;
  return {
    category_code: errorDiagnostic(error.code).category_code,
    reason: "socket_path_too_long",
    next_action: `EVOPLUG_HOME 路径太长${measured}，请把 EVOPLUG_HOME 设置到更短的目录后重试`
  };
}

function homeIncompatibleDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (error.code !== "E_HOME_INCOMPATIBLE") {
    return null;
  }
  return {
    category_code: errorDiagnostic(error.code).category_code,
    reason: "home_incompatible",
    next_action:
      "该目录不是可用的产品 home：先用 evolve setup <host> 接入宿主，或在空目录运行 evolve init；也可以用 --home 或 EVOPLUG_HOME 指向已初始化的产品 home"
  };
}

function unknownCommandDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (error.code !== "E_CLI_UNKNOWN_COMMAND") {
    return null;
  }
  return {
    category_code: errorDiagnostic(error.code).category_code,
    reason: "cli_unknown_command",
    next_action: "运行 evolve --help 查看可用命令；命令名区分大小写，子命令之间用空格分隔"
  };
}

/** A disabled feature names the flag to turn on instead of a generic note. */
function disabledDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (error.code !== "E_DISABLED" || error.details.kind !== "field") {
    return null;
  }
  const feature = error.details.path.startsWith("feature.")
    ? error.details.path.slice("feature.".length)
    : null;
  return {
    category_code: "E_DISABLED",
    reason: error.details.rule,
    next_action: feature === null || feature.length === 0
      ? "该功能默认关闭：运行 evolve features list 查看开关名，再用 evolve features enable <name> 开启"
      : `该功能默认关闭：运行 evolve features enable ${feature} 后重试`
  };
}

/** Route-shape failures name the accepted Jev endpoint forms. */
function jevRouteDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (error.code !== "E_SCHEMA" || error.details.kind !== "field" || error.details.path !== "--endpoint") {
    return null;
  }
  const rule = error.details.rule;
  if (!rule.startsWith("chat_completions_or_messages:") && !rule.startsWith("full_path_required:")) {
    return null;
  }
  return {
    category_code: errorDiagnostic(error.code).category_code,
    reason: rule.slice(0, rule.indexOf(":")),
    next_action: rule.slice(rule.indexOf(":") + 1)
  };
}

/** Provider-metadata probe failures name the probe and the bypass flag. */
function metadataDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (error.code !== "E_SCHEMA" || error.details.kind !== "field") {
    return null;
  }
  const rule = error.details.rule;
  if (rule === "required_when_metadata_omits_model" && error.details.path === "--request-max-tokens") {
    return {
      category_code: errorDiagnostic(error.code).category_code,
      reason: "required_when_metadata_omits_model",
      next_action: "模型列表未包含所选模型：确认 --model 的模型 ID，或同时提供 --request-max-tokens 与 --question-max-tokens"
    };
  }
  if (error.details.path !== "--endpoint") {
    return null;
  }
  if (rule.startsWith("metadata_unreachable")) {
    return {
      category_code: errorDiagnostic(error.code).category_code,
      reason: "metadata_unreachable",
      next_action: "无法访问该 endpoint 的模型列表：检查网络、代理和主机名后重试，或加 --skip-probe 跳过探测"
    };
  }
  if (rule.startsWith("metadata_http_")) {
    const status = rule.slice("metadata_http_".length);
    return {
      category_code: errorDiagnostic(error.code).category_code,
      reason: "metadata_http_error",
      next_action: `模型列表返回 HTTP ${status}：确认 endpoint 是该网关的 API 根（不含 /chat/completions），或加 --skip-probe 跳过探测`
    };
  }
  if (rule === "metadata_json") {
    return {
      category_code: errorDiagnostic(error.code).category_code,
      reason: "metadata_json",
      next_action: "模型列表不是合法 JSON：确认 endpoint 指向 OpenAI 兼容网关，或加 --skip-probe 跳过探测"
    };
  }
  return null;
}

/**
 * Option-shape failures name the offending flag and how to see its contract.
 * The kernel validates the same rules for IPC callers, so this mapping covers
 * both the local parser and forwarded requests.
 */
function optionFieldDiagnostic(error: ErrorEnvelope): ErrorDiagnostic | null {
  if (error.code !== "E_SCHEMA" || error.details.kind !== "field") {
    return null;
  }
  const path = error.details.path;
  if (!path.startsWith("-")) {
    return null;
  }
  const category = errorDiagnostic(error.code).category_code;
  switch (error.details.rule) {
    case "unknown_option":
      return {
        category_code: category,
        reason: "unknown_option",
        next_action: `选项 ${path} 不属于该命令：运行 evolve <命令> --help 查看可用选项`
      };
    case "unknown_enum":
      return {
        category_code: category,
        reason: "unknown_enum",
        next_action: `选项 ${path} 的取值不在允许范围内：运行 evolve <命令> --help 查看可选值`
      };
    case "missing_value":
      return {
        category_code: category,
        reason: "missing_value",
        next_action: `选项 ${path} 缺少取值：在它后面跟一个值，或运行 evolve <命令> --help 查看用法`
      };
    case "boolean_takes_no_value":
      return {
        category_code: category,
        reason: "boolean_takes_no_value",
        next_action: `选项 ${path} 是开关，不接受取值`
      };
    case "empty_value":
      return {
        category_code: category,
        reason: "empty_value",
        next_action: `选项 ${path} 的值为空：给一个非空值`
      };
    case "must_be_integer":
    case "must_be_safe_integer":
      return {
        category_code: category,
        reason: error.details.rule,
        next_action: `选项 ${path} 需要整数：检查取值是否为十进制整数`
      };
    default:
      return null;
  }
}

export function cliFailure(command: string, error: ErrorEnvelope): CliJsonOutput {
  const base = errorDiagnostic(error.code);
  const lock = kernelLockDiagnostic(error);
  const socketPath = socketPathDiagnostic(error);
  const diagnostic =
    lock ??
    socketPath ??
    jevRouteDiagnostic(error) ??
    metadataDiagnostic(error) ??
    optionFieldDiagnostic(error) ??
    homeIncompatibleDiagnostic(error) ??
    unknownCommandDiagnostic(error) ??
    disabledDiagnostic(error) ??
    base;
  return {
    schema_version: CLI_RESULT_SCHEMA_VERSION,
    command,
    ok: false,
    error,
    diagnostic
  };
}

/** Converts a typed service result into the JSON body of `rsi.cli/1`. */
export function encodeResultValue(value: unknown): JsonValue {
  return toJsonValue(value);
}

/** One-line human summary; the structured object remains the contract. */
export function renderHuman(output: CliJsonOutput): string {
  if (output.ok) {
    return `evolve ${output.command}: ok\n${JSON.stringify(output.result, null, 2)}`;
  }
  const diagnostic = output.diagnostic ?? errorDiagnostic(output.error.code);
  return `evolve ${output.command}: ${diagnostic.category_code} (${diagnostic.reason}, ${output.error.stage})\n下一步：${diagnostic.next_action}\n${JSON.stringify(output.error, null, 2)}`;
}
