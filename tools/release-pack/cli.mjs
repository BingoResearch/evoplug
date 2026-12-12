#!/usr/bin/env node
// Release package builder: one tarball per host.
//
// Usage:
//   node tools/release-pack/cli.mjs --version 0.1.0-alpha.2 --out release/
//
// The repository root `release/` directory is the established output location.
// Outputs that would shadow the repository root, a source directory, docs, or a
// symlink alias into them are rejected before any build starts.
//
// Inputs:
//   - the workspace build (`tsc -b tsconfig.build.json` and the kernel bundle)
//   - one single-file runtime artifact per host under `--artifacts`
//     (default `<root>/dist/release-runtime/<host>`), produced by
//     `tools/runtime-artifact/cli.mjs --single-file`.
//
// Each `<out>/evoplug-<version>-<host>.tar.gz` carries only runtime files:
// `bin/evolve`, the CLI and kernel dist JavaScript, the compiled
// `@evoplug/*` packages they import, migrations, schemas, `runtime/<host>/`,
// `LICENSE`, `VERSION`, `INSTALL.md` and `MANIFEST.json`. TypeScript sources,
// declarations, source maps and tests are never copied. The tool also writes
// `<out>/SHA256SUMS` and `<out>/RELEASE-NOTES.md`.
//
// Exit codes: 0 success, 1 build/validation failure, 2 invalid arguments.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluateRelease, MANDATORY_GATE_IDS, RELEASE_EVALUATOR_VERSION } from "../../scripts/release-evaluator.mjs";
import {
  outputOverlapsSourceTree as sharedOutputOverlapsSourceTree,
  sourceSnapshot as computeSourceSnapshot
} from "../../scripts/source-snapshot.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..", "..");
const DEFAULT_ARTIFACTS = join("dist", "release-runtime");
const HOSTS = ["pi", "oh-my-pi", "step-code", "opencode", "openhands-sdk", "claude-code", "codex"];
const PACKAGE_NAME = "evoplug";
const EXCLUDED_PACKAGES = new Set(["@evoplug/test-support"]);
const FORBIDDEN_CREDENTIALS = /sk-or-|sk-ant-|sk-proj-|oc_sk_/u;

const USAGE = `Usage: node tools/release-pack/cli.mjs --version VERSION --out DIR [options]

Options:
  --version VERSION    Release version, for example 0.1.0-alpha.2
  --out DIR            Output directory for tarballs and checksums, for
                       example release/ (also allowed: dist/, tests/artifacts/,
                       or a path outside the repository)
  --artifacts DIR      Prebuilt single-file runtime artifacts, one directory
                       per host (default: <root>/${DEFAULT_ARTIFACTS})
  --release-evidence FILE
                       Product verification JSON written by
                       scripts/verify-product.mjs. The bound release matrix is
                       re-hashed and re-evaluated before any verdict is used
                       (default: <root>/tests/artifacts/latest/verification.json)
  --root DIR           Workspace root (default: repository root)
  --help               Show this message

Exit codes: 0 success, 1 build/validation failure, 2 invalid arguments.
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const options = {
    version: null,
    out: null,
    artifacts: null,
    releaseEvidence: null,
    root: DEFAULT_ROOT,
    help: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = (name) => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`${name} requires a value`);
      }
      index += 1;
      return value;
    };
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--version") {
      options.version = take("--version");
    } else if (arg.startsWith("--version=")) {
      options.version = arg.slice("--version=".length);
    } else if (arg === "--out") {
      options.out = resolve(take("--out"));
    } else if (arg.startsWith("--out=")) {
      options.out = resolve(arg.slice("--out=".length));
    } else if (arg === "--artifacts") {
      options.artifacts = resolve(take("--artifacts"));
    } else if (arg.startsWith("--artifacts=")) {
      options.artifacts = resolve(arg.slice("--artifacts=".length));
    } else if (arg === "--release-evidence") {
      options.releaseEvidence = resolve(take("--release-evidence"));
    } else if (arg.startsWith("--release-evidence=")) {
      options.releaseEvidence = resolve(arg.slice("--release-evidence=".length));
    } else if (arg === "--root") {
      options.root = resolve(take("--root"));
    } else if (arg.startsWith("--root=")) {
      options.root = resolve(arg.slice("--root=".length));
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (options.help) {
    return options;
  }
  options.artifacts ??= resolve(options.root, DEFAULT_ARTIFACTS);
  options.releaseEvidence ??= resolve(options.root, "tests", "artifacts", "latest", "verification.json");
  if (options.version === null) {
    throw new UsageError("--version is required");
  }
  if (options.out === null) {
    throw new UsageError("--out is required");
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u.test(options.version)) {
    throw new UsageError("--version must be a semver version such as 0.1.0-alpha.2");
  }
  return options;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function walkFiles(root, prefix = "") {
  const files = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...walkFiles(root, path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

function copyMatching(sourceRoot, destinationRoot, predicate) {
  for (const path of walkFiles(sourceRoot)) {
    if (!predicate(path)) continue;
    const destination = join(destinationRoot, ...path.split("/"));
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(sourceRoot, ...path.split("/")), destination);
  }
}

function isJavaScript(path) {
  return (
    path.endsWith(".js") &&
    !path.endsWith(".test.js") &&
    !path.endsWith(".d.ts") &&
    !path.split("/").includes("testing")
  );
}

function packageDirectory(root, name) {
  const short = name.slice("@evoplug/".length);
  const candidates = [join(root, "packages", short)];
  if (short.startsWith("adapter-")) {
    candidates.push(join(root, "adapters", short.slice("adapter-".length)));
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
  }
  return null;
}

/**
 * Static closure of workspace packages reachable from the CLI and kernel dist
 * JavaScript. Package names are read from quoted `@evoplug/<name>` specifiers;
 * this also catches `import.meta.resolve("@evoplug/...")`.
 */
function workspacePackageClosure(root) {
  const queue = ["@evoplug/core", "@evoplug/ipc", "@evoplug/kernel", "@evoplug/storage"];
  const seen = new Set();
  const scanRoots = [
    join(root, "apps", "cli", "dist"),
    join(root, "apps", "kernel", "dist")
  ];
  for (const root of scanRoots) {
    for (const path of walkFiles(root)) {
      if (!isJavaScript(path)) continue;
      const text = readFileSync(join(root, ...path.split("/")), "utf8");
      for (const match of text.matchAll(/["'](@evoplug\/[a-z0-9-]+)(?:\/[^"']*)?["']/gu)) {
        queue.push(match[1]);
      }
    }
  }
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name) || EXCLUDED_PACKAGES.has(name)) continue;
    const directory = packageDirectory(root, name);
    if (directory === null) {
      throw new Error(`runtime package not found: ${name}`);
    }
    seen.add(name);
    const dist = join(directory, "dist");
    if (!existsSync(dist)) continue;
    for (const path of walkFiles(dist)) {
      if (!isJavaScript(path)) continue;
      const text = readFileSync(join(dist, ...path.split("/")), "utf8");
      for (const match of text.matchAll(/["'](@evoplug\/[a-z0-9-]+)(?:\/[^"']*)?["']/gu)) {
        queue.push(match[1]);
      }
    }
  }
  return [...seen].sort();
}

function installDocument(hostId, version, compatibility) {
  const hostLabel = {
    pi: "Pi",
    "oh-my-pi": "oh-my-pi",
    "step-code": "Step Code",
    opencode: "OpenCode",
    "openhands-sdk": "OpenHands SDK",
    "claude-code": "Claude Code",
    codex: "Codex"
  }[hostId];
  const launch = {
    pi: "`pi`",
    "oh-my-pi": "`omp`，需要 Bun 在 PATH；首次可用 `OMP_SKIP_SETUP=1` 跳过登录向导",
    "step-code": "`step`，首次按提示选择主题",
    opencode: "`opencode`",
    "openhands-sdk": "在嵌入应用里创建 conversation，SDK 从持久化目录发现插件",
    "claude-code": "`claude`",
    codex: "`codex`，首次按宿主提示信任 hook"
  }[hostId];
  const commandRows = hostId === "claude-code"
    ? `| \`/evoplug:evoplug\` | 显示 Jev 状态与待确认的候选 |
| \`/evoplug:pending\` | 列出待确认的候选 |
| \`/evoplug:ask <id>\` | 安排某个候选在下一次会话开始时再问一次 |
| \`/evoplug:jev\` | 显示终端配置 Jev 的命令 |`
    : hostId === "codex"
      ? "本宿主没有斜杠命令；用内置的 `evoplug` 工具和下文终端命令查看状态与候选。"
      : hostId === "openhands-sdk"
        ? "本宿主没有斜杠命令，使用下文的终端命令。"
        : `| \`/evoplug\` | 显示 Jev 状态与待确认的候选 |
| \`/evoplug pending\` | 列出待确认的候选 |
| \`/evoplug ask <id>\` | 安排某个候选在下一次会话开始时再问一次 |
| \`/evoplug jev\` | 在宿主内配置 Jev |`;
  const confirmNote = hostId === "openhands-sdk"
    ? "本宿主没有确认通道，生成能力保持 `unknown`。"
    : hostId === "claude-code"
      ? "首次交互会话会要求一次真人确认。`claude -p` 不弹确认框，候选留到下一次交互会话。"
      : "首次交互会话会要求一次真人确认。";
  return `# evoplug ${version} ${hostLabel} 安装说明

本包提供 ${hostLabel} 宿主的运行时产物。运行需要 Node.js ${compatibility.node}；存储层使用 \`node:sqlite\`。

## 解包

\`\`\`sh
tar -xzf evoplug-${version}-${hostId}.tar.gz
cd evoplug-${version}-${hostId}
\`\`\`

包内 \`bin/evolve\`、\`apps/\`、\`node_modules/\`、\`migrations/\`、\`schemas/\` 与 \`runtime/${hostId}/\` 的相对位置不能改动。

## 安装

\`\`\`sh
bin/evolve setup
\`\`\`

\`setup\` 从包内 \`MANIFEST.json\` 读取宿主 id，从 \`runtime/${hostId}/\` 取运行时产物，完成初始化、宿主接入和运行时安装。默认写入 \`~/.evoplug\`；设置 \`EVOPLUG_HOME\` 时写入该目录。重复执行是幂等的，已有数据不会覆盖。

源码目录直接运行时要显式给宿主和产物目录：

\`\`\`sh
node apps/cli/dist/main.js setup ${hostId} --artifact-dir dist/release-runtime/${hostId}
\`\`\`

常用参数：

| 参数 | 作用 |
|---|---|
| \`--artifact-dir DIR\` | 指定宿主运行时产物目录 |
| \`--mode MODE\` | 覆盖 adapter 默认模式 |
| \`--config-space NAME\` | 覆盖默认配置空间 |
| \`--skip-jev\` | 跳过 Jev 配置，安装后状态为 \`not_configured\` |
| \`--yes\` | 非交互执行，Jev 只在同时给出 key 或 \`--credential-env\` 时配置 |

全局参数（放在子命令之后）：

| 参数 | 作用 |
|---|---|
| \`--home DIR\` | 全局参数：指定 evoplug 数据目录 |
| \`--json\` | 全局参数：输出一个 \`rsi.cli/1\` 对象 |

安装后可以先看状态：

\`\`\`sh
bin/evolve status
\`\`\`

Jev 是可选项，未配置时状态显示 \`not_configured\`。在终端配置：

\`\`\`sh
printf '%s\\n' "$JEV_KEY" | bin/evolve setup jev \\
  --jev-endpoint https://openrouter.ai/api/v1/chat/completions \\
  --jev-model openai/gpt-4.1-nano \\
  --jev-key-stdin
\`\`\`

\`setup\` 交互运行时会先询问是否配置 Jev，默认使用同一 endpoint 与 model；key 留空或加 \`--skip-jev\` 跳过。

## 第一次打开宿主

${launch}

${hostId === "claude-code"
    ? "插件安装在 `$CLAUDE_CONFIG_DIR/skills/evoplug`，Claude Code 启动时按 `evoplug@skills-dir` 自动加载。hooks、斜杠命令和 MCP 确认框都随插件生效，不需要额外的启动参数，也不需要安装记录或 marketplace。"
    : hostId === "codex"
      ? "确认 MCP server 写在 `$CODEX_HOME/config.toml` 的受管区块里，每条会话都会加载。hooks 写在 `$CODEX_HOME/hooks.json`。启动时不需要选择额外的 profile。"
      : "内核由宿主运行时按需拉起，空闲 30 分钟后退出，不需要手动启动服务。"}

${confirmNote}

## 在宿主里使用

${hostId === "openhands-sdk" ? commandRows : `| 命令 | 作用 |
|---|---|
${commandRows}`}

${hostId === "claude-code"
    ? "命令由插件命名空间提供，结果来自只读的 `evoplug.js --command`。"
    : hostId === "codex"
      ? "Codex 通过 hooks 与 MCP server 接入，没有独立命令；状态与候选在终端查看。"
      : hostId === "openhands-sdk"
        ? "结果来自只读的 `evoplug.js --command`。"
        : "斜杠命令直接调用只读的 `evoplug.js --command`。"}

终端里也能完成同样的操作：

\`\`\`sh
bin/evolve status
bin/evolve skills pending
bin/evolve skills show <id>
bin/evolve skills ask <id>
\`\`\`

会话结束时内核立即复盘。宿主不发结束事件时，内核等会话租约过期再复盘；常驻运行时与 MCP 确认进程的租约约 80 秒。复盘生成的候选在下一次会话开始时确认。

## 卸载

\`\`\`sh
bin/evolve uninstall
\`\`\`

默认动作：停止内核，detach 已接入的宿主，删除 evoplug 写入的扩展、插件、hook 登记、确认通道文件和运行时产物，撤销受管根与宿主环境登记。已采用的 skill 保留；\`$EVOPLUG_HOME\` 下的数据库、配置、日志与 key 文件保留。

| 参数 | 作用 |
|---|---|
| \`--remove-skills\` | 删除哈希仍与采用时一致的已采用 skill |
| \`--purge\` / \`--purge-data\` | 删除整个 \`$EVOPLUG_HOME\`（两个写法等价） |
| \`--dry-run\` | 只列出将删除或修改的路径，不改动磁盘 |
| \`--yes\` | 跳过交互确认 |
| \`<host>\` | 只 detach 指定宿主 |

不指定 \`<host>\` 时 detach 所有已接入的宿主。本包只服务 ${hostLabel}，通常不需要指定。

## 详细文档

完整步骤、逐宿主差异、确认框行为与故障排查见仓库文档 \`docs/evoplug-安装说明-2026-11-18.md\` 的「安装」「第一次打开宿主」「卸载」「故障排查」各节。
`;
}

const EVIDENCE_SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const SAFE_TOKEN_PATTERN = /^[a-z][a-z0-9_]{0,31}$/u;
const SAFE_REASON_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/u;
const SAFE_PATH_PATTERN = /^[A-Za-z0-9_.:@+\/-]{1,300}$/u;
const STALE_EVIDENCE_PROBLEMS = new Set([
  "evidence_source_snapshot_mismatch",
  "release_matrix_source_mismatch"
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEvidenceSha256(value) {
  return typeof value === "string" && EVIDENCE_SHA256_PATTERN.test(value);
}

function evidenceSha256(path) {
  return `sha256:${sha256File(path)}`;
}

function safeToken(value) {
  return typeof value === "string" && SAFE_TOKEN_PATTERN.test(value) ? value : "unknown";
}

function sortedReasons(values) {
  return [...new Set(values.filter((value) => typeof value === "string"))]
    .sort((left, right) => left.localeCompare(right, "en"));
}

function safeReasons(values) {
  return sortedReasons(values).filter((value) => SAFE_REASON_PATTERN.test(value));
}

function sameReasons(left, right) {
  return left.length === right.length && left.every((reason, index) => reason === right[index]);
}

function gateStatuses(gates) {
  if (!Array.isArray(gates)) return null;
  return gates
    .filter(isRecord)
    .map((gate) => JSON.stringify([gate.id ?? null, gate.status ?? null, gate.policy_mode ?? null]))
    .sort((left, right) => left.localeCompare(right, "en"));
}

function sameGateStatuses(left, right) {
  const a = gateStatuses(left);
  const b = gateStatuses(right);
  return a !== null && b !== null && a.length === b.length && a.every((value, index) => value === b[index]);
}

function readJsonObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Lexically resolve an `artifact:<relative>` ref against a base directory.
 * URLs, absolute paths, and `..` traversal are rejected instead of being
 * fetched or read. Returns the resolved path plus its POSIX relative form.
 */
function resolveArtifactRelative(baseDirectory, ref) {
  if (typeof ref !== "string" || !ref.startsWith("artifact:")) return null;
  const artifactPath = ref.slice("artifact:".length);
  if (artifactPath.length === 0 || isAbsolute(artifactPath) || artifactPath.split(/[\\/]/u).includes("..")) {
    return null;
  }
  const target = resolve(baseDirectory, ...artifactPath.split("/"));
  const relativeTarget = relative(baseDirectory, target);
  if (relativeTarget.length === 0 || relativeTarget.startsWith("..") || isAbsolute(relativeTarget)) {
    return null;
  }
  return { path: target, relativePath: relativeTarget.split(sep).join("/") };
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Classify a supported artifact ref target. A valid target is a regular file
 * whose real path stays inside the real base directory. Final or parent
 * symlinks that escape the base are rejected, so a lexical `..` check alone
 * cannot be bypassed.
 */
function containedRegularFile(baseDirectory, target) {
  if (!existsSync(target)) return "missing";
  const stat = lstatOrNull(target);
  if (stat === null) return "missing";
  if (stat.isSymbolicLink() || !stat.isFile()) return "unsupported";
  let baseReal;
  let targetReal;
  try {
    baseReal = realpathSync(baseDirectory);
    targetReal = realpathSync(target);
  } catch {
    return "missing";
  }
  if (targetReal === baseReal || targetReal.startsWith(baseReal + sep)) return "ok";
  return "unsupported";
}

/**
 * Resolve an `artifact:<relative>` ref to a local regular file. Only local
 * relative paths are supported; URLs, absolute paths, `..` traversal, and
 * symlink boundaries that leave the base directory are rejected.
 */
function resolveLocalArtifact(baseDirectory, ref) {
  const relativeArtifact = resolveArtifactRelative(baseDirectory, ref);
  if (relativeArtifact === null) return { problem: "unsupported" };
  const status = containedRegularFile(baseDirectory, relativeArtifact.path);
  if (status !== "ok") return { problem: status };
  return relativeArtifact;
}

/**
 * `evaluateRelease` is a pure structural validator: it checks that a passed
 * gate declares evidence refs, but never opens them. Readiness also requires
 * each local artifact ref to exist and match its declared hash. Unsupported or
 * missing refs keep the evidence at `internal_validated` and never ready.
 *
 * Every attempted ref is also returned as an artifact record so the verified
 * files can be exported into the release output without re-resolving refs.
 */
function verifyPassedGateEvidence(gates, baseDirectory) {
  const problems = [];
  const artifacts = [];
  if (!Array.isArray(gates)) return { problems: ["gate_evidence_gates_invalid"], artifacts };
  for (const gate of gates) {
    if (!isRecord(gate) || gate.required === false) continue;
    const sampled = gate.status === "passed_sampled";
    if (gate.status !== "passed" && !sampled) continue;
    if (typeof gate.id !== "string" || !MANDATORY_GATE_IDS.includes(gate.id)) continue;
    if (sampled && !["p", "cost"].includes(gate.id)) {
      problems.push(`gate_evidence_sampled_not_allowed:${gate.id}`);
      continue;
    }
    if (sampled && gate.policy_mode !== "sampled_release") {
      problems.push(`gate_evidence_sampled_policy_missing:${gate.id}`);
      continue;
    }
    const refs = Array.isArray(gate.evidence_refs) ? gate.evidence_refs : [];
    if (refs.length === 0) {
      problems.push(`gate_evidence_missing:${gate.id}`);
      continue;
    }
    for (const entry of refs) {
      const record = {
        gate: gate.id,
        ref: isRecord(entry) && typeof entry.ref === "string" ? entry.ref : null,
        sha256: isRecord(entry) && isEvidenceSha256(entry.sha256) ? entry.sha256 : null,
        path: null,
        relativePath: null,
        problem: null
      };
      if (!isRecord(entry) || typeof entry.ref !== "string" || !isEvidenceSha256(entry.sha256)) {
        record.problem = `gate_evidence_ref_invalid:${gate.id}`;
        problems.push(record.problem);
        artifacts.push(record);
        continue;
      }
      const target = resolveLocalArtifact(baseDirectory, entry.ref);
      if (target.problem === "unsupported") {
        record.problem = `gate_evidence_ref_unsupported:${gate.id}`;
        problems.push(record.problem);
        artifacts.push(record);
        continue;
      }
      if (target.problem === "missing") {
        record.problem = `gate_evidence_file_missing:${gate.id}`;
        problems.push(record.problem);
        artifacts.push(record);
        continue;
      }
      let actual;
      try {
        actual = evidenceSha256(target.path);
      } catch {
        record.problem = `gate_evidence_unreadable:${gate.id}`;
        problems.push(record.problem);
        artifacts.push(record);
        continue;
      }
      record.path = target.path;
      record.relativePath = target.relativePath;
      if (actual !== entry.sha256) {
        record.problem = `gate_evidence_hash_mismatch:${gate.id}`;
        problems.push(record.problem);
      }
      artifacts.push(record);
    }
  }
  return { problems: [...new Set(problems)], artifacts };
}

/**
 * Resolve the `artifact:<relative>` binding recorded by verify-product. The
 * referenced file must stay inside the evidence directory's real path and
 * match the bound hash, so a release note can name the exact matrix it was
 * derived from.
 */
function resolveEvidenceArtifact(evidencePath, binding) {
  if (!isRecord(binding)) return { problem: "release_matrix_binding_missing" };
  if (typeof binding.ref !== "string" || !binding.ref.startsWith("artifact:") || !isEvidenceSha256(binding.sha256)) {
    return { problem: "release_matrix_binding_invalid" };
  }
  const base = dirname(evidencePath);
  const relativeArtifact = resolveArtifactRelative(base, binding.ref);
  if (relativeArtifact === null) return { problem: "release_matrix_binding_invalid" };
  const target = relativeArtifact.path;
  const status = containedRegularFile(base, target);
  if (status === "missing") return { problem: "release_matrix_missing" };
  if (status !== "ok") return { problem: "release_matrix_binding_invalid" };
  let actual;
  try {
    actual = evidenceSha256(target);
  } catch {
    return { problem: "release_matrix_unreadable" };
  }
  if (actual !== binding.sha256) return { problem: "release_matrix_hash_mismatch" };
  return {
    path: target,
    ref: binding.ref,
    sha256: binding.sha256,
    relativePath: relativeArtifact.relativePath
  };
}

function emptyEvidence(state, problems, sha256 = null) {
  return {
    state,
    releaseVerdict: state === "not_supplied" ? "not_run" : "not_validated",
    releaseReady: false,
    productVerdict: "unknown",
    hostExecution: "unknown",
    blockedReasons: [],
    readinessProblems: [],
    evidenceSha256: sha256,
    evidenceSourceSnapshot: null,
    matrix: null,
    gateArtifacts: [],
    problems
  };
}

/**
 * Read release evidence without upgrading it.
 *
 * Only output from `scripts/verify-product.mjs` is accepted. The bound
 * `release-matrix.json` is re-hashed, re-evaluated through the shared
 * release evaluator, and compared with the recorded verdicts. Any absent,
 * unrecognized, inconsistent, or source-mismatched evidence yields a
 * non-passed state, so arbitrary JSON cannot claim a validated release.
 */
function readReleaseEvidence(path) {
  if (!existsSync(path)) {
    return emptyEvidence("not_supplied", ["evidence_missing"]);
  }
  let digest;
  try {
    digest = evidenceSha256(path);
  } catch {
    return emptyEvidence("invalid", ["evidence_unreadable"]);
  }
  const evidence = readJsonObject(path);
  if (evidence === null) {
    return emptyEvidence("invalid", ["evidence_json_invalid"], digest);
  }
  if (evidence.schema_version !== "evoplug.product_verification/1") {
    return emptyEvidence("invalid", ["evidence_schema_unrecognized"], digest);
  }

  const problems = [];
  const evaluation = isRecord(evidence.release_evaluation) ? evidence.release_evaluation : null;
  if (evaluation === null) {
    problems.push("release_evaluation_missing");
  } else {
    if (evaluation.schema_version !== "evoplug.release_evaluation/1") {
      problems.push("release_evaluation_schema_unrecognized");
    }
    if (evaluation.evaluator_version !== RELEASE_EVALUATOR_VERSION) {
      problems.push("release_evaluation_version_unrecognized");
    }
    if (typeof evaluation.release_verdict !== "string") problems.push("release_evaluation_verdict_invalid");
    if (!Array.isArray(evaluation.blocked_reasons)) problems.push("release_evaluation_blocked_reasons_invalid");
    if (!isRecord(evaluation.matrix)) problems.push("release_evaluation_matrix_missing");
  }
  if (!isRecord(evidence.source_snapshot) || !isEvidenceSha256(evidence.source_snapshot.end_sha256)) {
    problems.push("source_snapshot_end_invalid");
  }
  if (typeof evidence.release_verdict !== "string") problems.push("release_verdict_missing");
  if (!Array.isArray(evidence.blocked_reasons)) problems.push("blocked_reasons_missing");

  const matrixFile = resolveEvidenceArtifact(path, evidence.release_matrix);
  if (matrixFile.problem !== undefined) problems.push(matrixFile.problem);

  let matrix = null;
  if (matrixFile.path !== undefined) {
    matrix = readJsonObject(matrixFile.path);
    if (matrix === null) problems.push("release_matrix_json_invalid");
  }
  const sourceSnapshot = isRecord(evidence.source_snapshot) ? evidence.source_snapshot.end_sha256 : undefined;
  if (matrix !== null) {
    if (matrix.schema_version !== "evoplug.release_matrix/1") problems.push("release_matrix_schema_unrecognized");
    if (!isRecord(matrix.evaluator) || matrix.evaluator.evaluator_version !== RELEASE_EVALUATOR_VERSION) {
      problems.push("release_matrix_evaluator_version_unrecognized");
    }
    const matrixSource = isRecord(matrix.hashes) ? matrix.hashes.source_snapshot_sha256 : undefined;
    if (!isEvidenceSha256(matrixSource)) problems.push("release_matrix_source_snapshot_invalid");
    if (isRecord(matrix.source) && typeof matrix.source.end_sha256 === "string" &&
        matrix.source.end_sha256 !== sourceSnapshot) {
      problems.push("release_matrix_source_mismatch");
    }
    if (isEvidenceSha256(matrixSource) && matrixSource !== sourceSnapshot) {
      problems.push("evidence_source_snapshot_mismatch");
    }
  }

  let recomputed = null;
  if (problems.length === 0) {
    try {
      recomputed = evaluateRelease({
        source_snapshot_sha256: matrix.hashes.source_snapshot_sha256,
        claim_scope: matrix.claim_scope,
        gates: matrix.gates
      });
    } catch {
      problems.push("release_matrix_evaluation_failed");
    }
  }

  if (recomputed !== null) {
    const recordedVerdicts = [
      ["release_verdict", evidence.release_verdict],
      ["release_evaluation", evaluation.release_verdict],
      ["release_matrix", isRecord(matrix.evaluator) ? matrix.evaluator.release_verdict : undefined]
    ];
    for (const [label, verdict] of recordedVerdicts) {
      if (verdict !== recomputed.release_verdict) problems.push(`release_verdict_mismatch_${label}`);
    }
    const recordedReasons = sortedReasons([
      ...(Array.isArray(evidence.blocked_reasons) ? evidence.blocked_reasons : []),
      ...(evaluation !== null && Array.isArray(evaluation.blocked_reasons) ? evaluation.blocked_reasons : [])
    ]);
    if (!sameReasons(recordedReasons, sortedReasons(recomputed.blocked_reasons))) {
      problems.push("release_blocked_reasons_mismatch");
    }
    if (isRecord(evaluation.matrix)) {
      if (evaluation.matrix.source_snapshot_sha256 !== matrix.hashes.source_snapshot_sha256) {
        problems.push("release_evaluation_source_snapshot_mismatch");
      }
      if (evaluation.matrix.claim_scope !== matrix.claim_scope) {
        problems.push("release_evaluation_claim_scope_mismatch");
      }
    }
    if (!sameGateStatuses(evaluation.gates, recomputed.gates)) {
      problems.push("release_evaluation_gates_mismatch");
    }
  }

  if (problems.length > 0) {
    const uniqueProblems = [...new Set(problems)];
    const onlyStale = uniqueProblems.every((problem) => STALE_EVIDENCE_PROBLEMS.has(problem));
    const gateArtifacts = matrix !== null && Array.isArray(matrix.gates)
      ? verifyPassedGateEvidence(matrix.gates, dirname(matrixFile.path)).artifacts
      : [];
    return {
      ...emptyEvidence(onlyStale ? "stale" : "invalid", uniqueProblems, digest),
      evidenceSourceSnapshot: isEvidenceSha256(sourceSnapshot) ? sourceSnapshot : null,
      matrix: matrixFile.path === undefined
        ? null
        : {
          ref: matrixFile.ref,
          sha256: matrixFile.sha256,
          path: matrixFile.path,
          relativePath: matrixFile.relativePath
        },
      gateArtifacts
    };
  }

  const verdict = recomputed.release_verdict;
  const readinessProblems = [];
  if (verdict === "passed") {
    if (evidence.product_verdict !== "passed") readinessProblems.push("product_verdict_not_passed");
    if (evidence.acceptance_verdict !== "passed") readinessProblems.push("acceptance_verdict_not_passed");
    if (evidence.host_execution !== "attempted") readinessProblems.push("host_execution_not_attempted");
  }
  const gateEvidence = verifyPassedGateEvidence(matrix.gates, dirname(matrixFile.path));
  return {
    state: gateEvidence.problems.length === 0 ? "validated" : "internal_validated",
    releaseVerdict: verdict,
    releaseReady: verdict === "passed" && readinessProblems.length === 0 && gateEvidence.problems.length === 0,
    productVerdict: safeToken(evidence.product_verdict),
    hostExecution: safeToken(evidence.host_execution),
    blockedReasons: safeReasons(recomputed.blocked_reasons),
    readinessProblems,
    evidenceSha256: digest,
    evidenceSourceSnapshot: isEvidenceSha256(sourceSnapshot) ? sourceSnapshot : null,
    matrix: {
      ref: matrixFile.ref,
      sha256: matrixFile.sha256,
      path: matrixFile.path,
      relativePath: matrixFile.relativePath
    },
    gateArtifacts: gateEvidence.artifacts,
    problems: gateEvidence.problems
  };
}

function releaseEvidenceLabel(root, path) {
  const relativePath = relative(root, path);
  if (relativePath.length > 0 && !relativePath.startsWith("..") && !isAbsolute(relativePath)) {
    return relativePath.split(sep).join("/");
  }
  return basename(path);
}

function snapshotChangedFiles(before, after) {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  return [...names]
    .filter((name) => before.files[name] !== after.files[name])
    .sort((left, right) => left.localeCompare(right, "en"));
}

/**
 * Bind a structurally valid evidence record to the source snapshot actually
 * packaged. A passed verdict from another source snapshot is stale, and any
 * source change between the before/after captures wins over the evidence.
 */
function bindReleaseEvidenceSource(evidence, { before, after, outputOverlapsSource }) {
  const changedFiles = snapshotChangedFiles(before, after);
  const stable = changedFiles.length === 0;
  const evidenceSource = isEvidenceSha256(evidence.evidenceSourceSnapshot)
    ? evidence.evidenceSourceSnapshot
    : null;
  const source = {
    before: before.sha256,
    after: after.sha256,
    stable,
    changedFiles,
    evidence: evidenceSource,
    output_overlaps_source: outputOverlapsSource
  };
  if (evidence.state !== "validated" && evidence.state !== "internal_validated") {
    return { ...evidence, source };
  }
  const problems = [];
  if (outputOverlapsSource) problems.push("output_overlaps_source_tree");
  if (!stable) problems.push("source_changed_during_packaging");
  if (evidenceSource === null) {
    problems.push("evidence_source_snapshot_missing");
  } else if (evidenceSource !== after.sha256) {
    problems.push("evidence_source_snapshot_mismatch_current");
  }
  if (problems.length === 0) {
    return { ...evidence, source };
  }
  return {
    ...evidence,
    state: "stale",
    releaseVerdict: "not_validated",
    releaseReady: false,
    problems: [...new Set([...(evidence.problems ?? []), ...problems])],
    source
  };
}

function posixDirname(relativePath) {
  const index = relativePath.lastIndexOf("/");
  return index === -1 ? "" : relativePath.slice(0, index);
}

function posixJoin(prefix, relativePath) {
  return prefix.length === 0 ? relativePath : `${prefix}/${relativePath}`;
}

/**
 * Create each missing path segment one level at a time below `baseReal` and
 * reject any existing symlink or directory that resolves outside the real
 * base. This keeps writes inside the real output even if a parent directory
 * is a symlink planted between packaging runs.
 */
function ensureDirectoryWithin(baseReal, relativePath) {
  let current = baseReal;
  if (relativePath.length === 0) return current;
  for (const part of relativePath.split("/")) {
    if (part.length === 0 || part === "." || part === "..") {
      throw new Error(`unsafe release evidence directory: ${relativePath}`);
    }
    current = join(current, part);
    const stat = lstatOrNull(current);
    if (stat === null) {
      mkdirSync(current, { mode: 0o755 });
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`release evidence path is not a real directory: ${current}`);
    }
    const real = realpathSync(current);
    if (real !== baseReal && !real.startsWith(baseReal + sep)) {
      throw new Error(`release evidence path escapes the output: ${current}`);
    }
  }
  return current;
}

/**
 * Copy one evidence file without overwriting prior artifacts. A destination
 * with identical bytes is reused; a symlink, directory, or different-byte file
 * is rejected. The copied bytes are re-hashed so a TOCTOU change cannot bind
 * the notes to different evidence.
 */
function copyEvidenceFile(source, destination, expectedSha) {
  const sourceStat = lstatOrNull(source);
  if (sourceStat === null || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error(`release evidence source is not a regular file: ${source}`);
  }
  const existing = lstatOrNull(destination);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`release evidence destination is a symlink: ${destination}`);
    }
    if (!existing.isFile()) {
      throw new Error(`release evidence destination is not a regular file: ${destination}`);
    }
    if (evidenceSha256(destination) !== expectedSha) {
      throw new Error(`release evidence destination has different bytes: ${destination}`);
    }
    return "reused";
  }
  try {
    copyFileSync(source, destination, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code === "EEXIST") {
      const stat = lstatOrNull(destination);
      if (stat !== null && stat.isFile() && !stat.isSymbolicLink() &&
          evidenceSha256(destination) === expectedSha) {
        return "reused";
      }
    }
    throw error;
  }
  if (evidenceSha256(destination) !== expectedSha) {
    throw new Error(`release evidence copy hash mismatch: ${destination}`);
  }
  return "copied";
}

function writeEvidenceFile(destination, content) {
  const bytes = Buffer.from(content);
  const existing = lstatOrNull(destination);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`release evidence destination is a symlink: ${destination}`);
    }
    if (!existing.isFile()) {
      throw new Error(`release evidence destination is not a regular file: ${destination}`);
    }
    if (!readFileSync(destination).equals(bytes)) {
      throw new Error(`release evidence destination has different bytes: ${destination}`);
    }
    return "reused";
  }
  try {
    writeFileSync(destination, bytes, { flag: "wx", mode: 0o644 });
  } catch (error) {
    if (error?.code === "EEXIST" && readFileSync(destination).equals(bytes)) return "reused";
    throw error;
  }
  return "copied";
}

function normalizeArtifactRelative(relativePath, absolutePath) {
  const candidate = typeof relativePath === "string" && relativePath.length > 0
    ? relativePath
    : basename(absolutePath);
  if (candidate.length === 0 || candidate.startsWith("/") || candidate.split("/").includes("..")) {
    throw new Error(`unsafe release evidence relative path: ${candidate}`);
  }
  return candidate;
}

/**
 * Export the validated evidence as a self-contained, independently
 * re-verifiable tree. The verification file, the release matrix at its
 * original relative path, and every required passed gate artifact are copied
 * byte-for-byte, with an index that names each ref and hash. Relative refs stay
 * resolvable because the original matrix directory is preserved beneath
 * `release-evidence/`. If any required gate artifact cannot be exported, the
 * export is marked incomplete so release readiness stays false.
 */
function writeReleaseEvidenceCopies(output, evidence, evidencePath) {
  if (evidence.state !== "validated" && evidence.state !== "internal_validated" && evidence.state !== "stale") {
    return null;
  }
  if (evidence.matrix === null || typeof evidence.matrix.path !== "string") return null;
  if (typeof evidence.evidenceSha256 !== "string" || typeof evidence.matrix.sha256 !== "string") return null;

  const outputReal = realpathSync(output);
  const directory = join(output, "release-evidence");
  const existing = lstatOrNull(directory);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`release evidence destination is a symlink: ${directory}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`release evidence destination is not a directory: ${directory}`);
    }
    const real = realpathSync(directory);
    if (real !== outputReal && !real.startsWith(outputReal + sep)) {
      throw new Error(`release evidence destination escapes the output: ${directory}`);
    }
  } else {
    mkdirSync(directory, { mode: 0o755 });
  }
  const directoryReal = realpathSync(directory);
  if (directoryReal !== outputReal && !directoryReal.startsWith(outputReal + sep)) {
    throw new Error(`release evidence destination escapes the output: ${directory}`);
  }

  const verificationRelative = "verification.json";
  const indexRelative = "evidence-index.json";
  const matrixRelative = normalizeArtifactRelative(evidence.matrix.relativePath, evidence.matrix.path);
  const matrixDirectory = posixDirname(matrixRelative);
  const occupied = new Map([
    [verificationRelative, { role: "verification", sha256: evidence.evidenceSha256 }],
    [indexRelative, { role: "index", sha256: null }],
    [matrixRelative, { role: "release_matrix", sha256: evidence.matrix.sha256 }]
  ]);
  if (matrixRelative === verificationRelative || matrixRelative === indexRelative) {
    throw new Error(`release evidence relative path collision: ${matrixRelative}`);
  }

  copyEvidenceFile(evidencePath, join(directoryReal, verificationRelative), evidence.evidenceSha256);
  ensureDirectoryWithin(directoryReal, matrixDirectory);
  copyEvidenceFile(
    evidence.matrix.path,
    join(directoryReal, ...matrixRelative.split("/")),
    evidence.matrix.sha256
  );

  const gates = [];
  let complete = true;
  for (const artifact of evidence.gateArtifacts ?? []) {
    // Keep the index deterministic: it records the durable export outcome,
    // not whether this run wrote or reused an identical existing copy.
    const record = {
      gate: artifact.gate,
      ref: artifact.ref,
      sha256: artifact.sha256,
      path: null,
      exported: false,
      problem: artifact.problem ?? null
    };
    if (artifact.path === null || artifact.relativePath === null || artifact.sha256 === null ||
        artifact.problem !== null) {
      complete = false;
      gates.push(record);
      continue;
    }
    const relativePath = posixJoin(matrixDirectory, artifact.relativePath);
    const prior = occupied.get(relativePath);
    if (prior !== undefined) {
      // Two gates may legitimately share one artifact ref when its hash agrees;
      // any other reuse of a destination path is a collision.
      if (prior.role !== "gate" || prior.sha256 !== artifact.sha256) {
        throw new Error(`release evidence relative path collision: ${relativePath}`);
      }
      record.path = relativePath;
      record.exported = true;
      gates.push(record);
      continue;
    }
    occupied.set(relativePath, { role: "gate", sha256: artifact.sha256 });
    ensureDirectoryWithin(directoryReal, posixDirname(relativePath));
    copyEvidenceFile(
      artifact.path,
      join(directoryReal, ...relativePath.split("/")),
      artifact.sha256
    );
    record.path = relativePath;
    record.exported = true;
    gates.push(record);
  }

  const index = {
    schema_version: "evoplug.release_evidence_export/1",
    evidence_state: evidence.state,
    complete,
    verification: { path: verificationRelative, sha256: evidence.evidenceSha256 },
    release_matrix: { ref: evidence.matrix.ref, path: matrixRelative, sha256: evidence.matrix.sha256 },
    gates
  };
  writeEvidenceFile(join(directoryReal, indexRelative), `${JSON.stringify(index, null, 2)}\n`);

  return {
    directory: "release-evidence",
    verification: `release-evidence/${verificationRelative}`,
    matrix: `release-evidence/${matrixRelative}`,
    index: `release-evidence/${indexRelative}`,
    artifacts: gates.filter((gate) => gate.path !== null).map((gate) => `release-evidence/${gate.path}`),
    complete
  };
}

function releaseNotes(version, compatibility, buildTime, evidence, evidenceLabel) {
  const rows = HOSTS.map((host) => {
    const range = compatibility[host].supported_range;
    return `| ${host} | \`${range}\` |`;
  }).join("\n");
  const verdict = evidence.state === "validated" || evidence.state === "internal_validated"
    ? evidence.releaseVerdict
    : evidence.state === "not_supplied" ? "not_run" : "not_validated";
  const verified = evidence.state === "validated";
  const reasons = evidence.blockedReasons.length > 0
    ? evidence.blockedReasons.map((reason) => `  - \`${reason}\``).join("\n")
    : "  - 无已记录的阻塞原因";
  const problems = evidence.problems.length > 0
    ? evidence.problems.map((problem) => `  - \`${problem}\``).join("\n")
    : "  - 无";
  const readiness = evidence.readinessProblems.length > 0
    ? evidence.readinessProblems.map((problem) => `  - \`${problem}\``).join("\n")
    : "  - 无";
  const bindings = [`证据文件：\`${evidenceLabel}\``];
  if (evidence.evidenceSha256 !== null) bindings.push(`证据文件 sha256：\`${evidence.evidenceSha256}\``);
  if (evidence.matrix !== null) {
    bindings.push(`release matrix：\`${evidence.matrix.ref}\`，sha256 \`${evidence.matrix.sha256}\``);
  }
  if (evidence.copies !== null && evidence.copies !== undefined) {
    bindings.push(`证据副本：\`${evidence.copies.verification}\``);
    bindings.push(`证据副本：\`${evidence.copies.matrix}\``);
    if (typeof evidence.copies.index === "string") {
      bindings.push(`证据索引：\`${evidence.copies.index}\``);
    }
    if (Array.isArray(evidence.copies.artifacts)) {
      bindings.push(`gate 证据副本：\`${evidence.copies.artifacts.length}\` 个`);
    }
    bindings.push(`证据副本完整性：\`${evidence.copies.complete === false ? "incomplete" : "complete"}\``);
  } else {
    bindings.push("证据副本：未生成");
  }
  const sourceLines = [];
  if (evidence.source !== undefined) {
    sourceLines.push(`来源快照（打包前）：\`${evidence.source.before}\``);
    sourceLines.push(`来源快照（打包后）：\`${evidence.source.after}\``);
    sourceLines.push(`证据来源快照：\`${evidence.source.evidence ?? "unknown"}\``);
    sourceLines.push(`打包期间源码稳定：\`${evidence.source.stable ? "yes" : "no"}\``);
    if (evidence.source.output_overlaps_source) {
      sourceLines.push("输出目录与源码树重叠：`yes`，来源快照不可信。");
    }
    if (!evidence.source.stable) {
      sourceLines.push("打包期间变化的文件：");
      const changed = evidence.source.changedFiles
        .filter((file) => SAFE_PATH_PATTERN.test(file))
        .map((file) => `  - \`${file}\``);
      sourceLines.push(changed.length > 0 ? changed.join("\n") : "  - 文件列表不可用");
    }
  } else {
    sourceLines.push("来源快照：未绑定");
  }
  const stateNote = {
    validated: "证据已通过 schema、矩阵绑定 hash、矩阵复算、gate 引用的本地证据 hash 校验，并与本次打包的来源快照绑定。",
    internal_validated: "证据只通过内部结构与矩阵复算校验；gate 引用的本地证据未全部核验，release ready 固定为 no。",
    stale: "证据或来源快照不匹配，按过期处理，其中的 verdict 不予采信。",
    invalid: "证据未通过校验，其中的 verdict 不予采信。",
    not_supplied: "未提供 release evidence，本次打包不声明 release verdict。"
  }[evidence.state];
  return `# evoplug ${version} 发布说明

## 版本

版本号：\`${version}\`。七个宿主包见下表。

## 宿主兼容区间

| 宿主 | 兼容区间 |
|---|---|
${rows}

## 本版范围

本版只交付 skill 闭环：会话采集、在线判定、退出后复盘生成 skill 候选、宿主原生确认、受管写入与读回、下次会话生效，以及停用和撤回。

四个开关默认关闭：\`managed_blocks\`、\`semantic_judge\`、\`config_autotune\`、\`active_replay\`。memory 与 instructions 跟随 \`managed_blocks\`，本版不启用。

## 当前证据状态

打包状态：成功。打包成功与 release 准出是两件事。
证据状态：\`${evidence.state}\`
release verdict：\`${verdict}\`
product verdict：\`${verified ? evidence.productVerdict : "unknown"}\`
host execution：\`${verified ? evidence.hostExecution : "unknown"}\`
release ready：\`${evidence.releaseReady ? "yes" : "no"}\`

阻塞原因：
${reasons}

准出待办：
${readiness}

${stateNote}

证据校验问题：
${problems}

来源快照绑定：
${sourceLines.join("\n")}

${bindings.join("\n")}

本文件只记录打包时读取的结构化 evidence。release verdict 只取自已校验的 \`evoplug.product_verification/1\` 证据：矩阵绑定 hash 匹配、矩阵可复算、每个 passed gate 引用的本地 \`artifact:\` 证据存在且 hash 匹配、证据来源快照与本次打包来源快照一致。证据副本按原相对路径树导出 verification、release matrix 与 gate 证据，并写入索引，便于脱离原目录复核；副本不覆盖既有文件，字节相同才复用。缺证据、证据无效、gate 证据缺失或 hash 不匹配、副本导出不完整、来源快照不一致，或打包前后源码发生变化时一律不声明 release ready。外部 URL、绝对路径、目录穿越与越界 symlink 的 evidence ref 不受支持。

打包时间：${buildTime}。
`;
}

function assertCleanPackage(stage) {
  const problems = [];
  for (const path of walkFiles(stage)) {
    if (path.endsWith(".ts") || path.endsWith(".map") || path.endsWith(".d.ts")) {
      problems.push(`forbidden build artifact: ${path}`);
      continue;
    }
    if (path.startsWith("tests/") || path.startsWith("docs/design/") || path.startsWith("paper/")) {
      problems.push(`forbidden directory: ${path}`);
      continue;
    }
    if (path.split("/").includes("testing")) {
      problems.push(`test helper: ${path}`);
      continue;
    }
    if (!/\.(?:js|json|md|sql|sh|py|txt)$/u.test(path)) continue;
    const text = readFileSync(join(stage, ...path.split("/")), "utf8");
    if (text.includes("/Users/")) {
      problems.push(`local user path in ${path}`);
    }
    if (text.includes("/tmp/evo-p")) {
      problems.push(`experiment path in ${path}`);
    }
    const credential = FORBIDDEN_CREDENTIALS.exec(text);
    if (credential !== null) {
      problems.push(`credential pattern "${credential[0]}" in ${path}`);
    }
  }
  return problems;
}

function buildOneHost(options, host, compatibility, source, buildTime) {
  const name = `${PACKAGE_NAME}-${options.version}-${host}`;
  const stageParent = join(options.out, ".stage");
  const stage = join(stageParent, name);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true, mode: 0o755 });

  // bin/evolve
  mkdirSync(join(stage, "bin"), { recursive: true });
  const evolve = `#!/bin/sh
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
exec node "$ROOT/apps/cli/dist/main.js" "$@"
`;
  writeFileSync(join(stage, "bin", "evolve"), evolve, { mode: 0o755 });
  chmodSync(join(stage, "bin", "evolve"), 0o755);

  // CLI and kernel build outputs. package.json keeps the ESM module type.
  for (const app of ["cli", "kernel"]) {
    const sourceRoot = join(options.root, "apps", app);
    mkdirSync(join(stage, "apps", app), { recursive: true });
    copyFileSync(join(sourceRoot, "package.json"), join(stage, "apps", app, "package.json"));
    const destinationDist = join(stage, "apps", app, "dist");
    mkdirSync(destinationDist, { recursive: true });
    copyMatching(join(sourceRoot, "dist"), destinationDist, isJavaScript);
  }

  // Compiled workspace packages actually imported at runtime.
  for (const packageName of workspacePackageClosure(options.root)) {
    const packageRoot = packageDirectory(options.root, packageName);
    const destination = join(stage, "node_modules", ...packageName.split("/"));
    mkdirSync(destination, { recursive: true });
    copyFileSync(join(packageRoot, "package.json"), join(destination, "package.json"));
    copyMatching(join(packageRoot, "dist"), join(destination, "dist"), isJavaScript);
    const glue = join(packageRoot, "runtime", "generation_local_conversation.py");
    if (existsSync(glue)) {
      mkdirSync(join(destination, "runtime"), { recursive: true });
      copyFileSync(glue, join(destination, "runtime", "generation_local_conversation.py"));
    }
  }

  // Migrations (SQL only; frozen fixtures are test material) and schemas.
  copyMatching(
    join(options.root, "migrations"),
    join(stage, "migrations"),
    (path) => path.endsWith(".sql") && !path.endsWith(".frozen")
  );
  copyMatching(join(options.root, "schemas"), join(stage, "schemas"), () => true);
  // Compiled workspace packages resolve `schemas/` from `<pkg>/node_modules`
  // because they live under `node_modules/@evoplug/<name>/dist` here.
  copyMatching(join(options.root, "schemas"), join(stage, "node_modules", "schemas"), () => true);

  // The host runtime artifact stays under runtime/<host>/.
  const artifact = join(options.artifacts, host);
  const artifactManifest = join(artifact, "evoplug.runtime", "manifest.json");
  if (!existsSync(artifactManifest)) {
    throw new Error(`missing runtime artifact manifest: ${relative(options.root, artifactManifest)}`);
  }
  mkdirSync(join(stage, "runtime"), { recursive: true });
  cpSync(artifact, join(stage, "runtime", host), { recursive: true });
  chmodSync(join(stage, "runtime", host, "evoplug.runtime", "config.json"), 0o600);

  copyFileSync(join(options.root, "LICENSE"), join(stage, "LICENSE"));
  writeFileSync(join(stage, "VERSION"), `${options.version}\n`);
  writeFileSync(
    join(stage, "INSTALL.md"),
    installDocument(host, options.version, compatibility)
  );

  const problems = assertCleanPackage(stage);
  if (problems.length > 0) {
    throw new Error(`package ${name} contains forbidden content:\n  ${problems.join("\n  ")}`);
  }

  const files = walkFiles(stage)
    .sort()
    .map((path) => ({
      path,
      sha256: sha256File(join(stage, ...path.split("/")))
    }));
  const manifest = {
    schema_version: "evoplug.release_package/1",
    package: PACKAGE_NAME,
    version: options.version,
    host,
    host_compatibility: {
      supported_range: compatibility[host].supported_range,
      tested_versions: compatibility[host].tested_versions,
      command: compatibility[host].command
    },
    node: compatibility.node,
    source: source,
    built_at: buildTime,
    files
  };
  writeFileSync(join(stage, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const tarPath = join(options.out, `${name}.tar.gz`);
  rmSync(tarPath, { force: true });
  const tar = spawnSync("tar", ["-czf", tarPath, "-C", stageParent, name], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    encoding: "utf8"
  });
  if (tar.status !== 0) {
    throw new Error(`tar failed for ${name}: ${tar.stderr.trim()}`);
  }
  rmSync(stage, { recursive: true, force: true });
  return {
    host,
    file: `${name}.tar.gz`,
    bytes: statSync(tarPath).size,
    sha256: sha256File(tarPath)
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`release-pack: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  // Reject a dangerous output directory before any mkdir, package build, or
  // checksum/report write. The shared snapshot helper treats the root, its
  // ancestors, the scanned source tree, docs, and realpath symlink aliases as
  // overlaps, so this stays one rule shared with verify-product.
  const outputBoundary = sharedOutputOverlapsSourceTree(options.root, options.out);
  if (outputBoundary.overlap) {
    process.stderr.write(
      `release-pack: refusing output directory that overlaps product source (${outputBoundary.reason}): ${options.out}\n`
    );
    return 2;
  }

  const rootPackage = JSON.parse(readFileSync(join(options.root, "package.json"), "utf8"));
  const hostVersionModule = await import(
    pathToFileURL(join(options.root, "apps", "kernel", "dist", "host-version.js")).href
  );
  const ranges = hostVersionModule.HOST_COMPATIBILITY;
  for (const host of HOSTS) {
    if (ranges[host] === undefined) {
      throw new Error(`missing host compatibility range for ${host}`);
    }
  }
  const compatibility = {
    ...ranges,
    node: rootPackage.engines.node
  };
  const source = {
    commit: git(options.root, ["rev-parse", "HEAD"]),
    dirty: git(options.root, ["status", "--porcelain"]).length > 0
  };
  source.identifier = source.dirty ? `${source.commit}-dirty` : source.commit;
  const buildTime = new Date().toISOString();
  const sourceBefore = computeSourceSnapshot(options.root, { output: options.out });
  const rawEvidence = readReleaseEvidence(options.releaseEvidence);

  mkdirSync(options.out, { recursive: true, mode: 0o755 });
  const results = [];
  for (const host of HOSTS) {
    results.push(buildOneHost(options, host, compatibility, source, buildTime));
    process.stdout.write(`release-pack: ${results[results.length - 1].file}\n`);
  }

  const sourceAfter = computeSourceSnapshot(options.root, { output: options.out });
  let releaseEvidence = bindReleaseEvidenceSource(rawEvidence, {
    before: sourceBefore,
    after: sourceAfter,
    outputOverlapsSource: outputBoundary.overlap
  });
  let evidenceCopies = null;
  try {
    evidenceCopies = writeReleaseEvidenceCopies(options.out, releaseEvidence, options.releaseEvidence);
  } catch (error) {
    releaseEvidence = {
      ...releaseEvidence,
      state: "stale",
      releaseVerdict: "not_validated",
      releaseReady: false,
      problems: [...new Set([...(releaseEvidence.problems ?? []), "evidence_copy_failed"])]
    };
    process.stderr.write(`release-pack: release evidence copy failed: ${error.message}\n`);
  }
  if (evidenceCopies !== null) {
    releaseEvidence = { ...releaseEvidence, copies: evidenceCopies };
    if (evidenceCopies.complete === false) {
      if (releaseEvidence.releaseReady) {
        process.stderr.write("release-pack: release evidence export is incomplete; release ready is no\n");
      }
      releaseEvidence = {
        ...releaseEvidence,
        state: releaseEvidence.state === "validated" ? "internal_validated" : releaseEvidence.state,
        releaseReady: false,
        problems: [...new Set([...(releaseEvidence.problems ?? []), "evidence_export_incomplete"])]
      };
    }
  }
  const evidenceLabel = releaseEvidenceLabel(options.root, options.releaseEvidence);
  if (releaseEvidence.state !== "validated") {
    process.stderr.write(
      `release-pack: release evidence is ${releaseEvidence.state} (${releaseEvidence.problems.join(", ")})\n`
    );
  } else if (!releaseEvidence.releaseReady) {
    process.stderr.write(
      `release-pack: release evidence validated but not release ready (${releaseEvidence.releaseVerdict})\n`
    );
  }

  writeFileSync(
    join(options.out, "SHA256SUMS"),
    results.map((entry) => `${entry.sha256}  ${entry.file}`).join("\n") + "\n"
  );
  writeFileSync(
    join(options.out, "RELEASE-NOTES.md"),
    releaseNotes(
      options.version,
      compatibility,
      buildTime,
      releaseEvidence,
      evidenceLabel
    )
  );

  process.stdout.write(`${JSON.stringify({
    ok: true,
    version: options.version,
    packages: results,
    release: {
      state: releaseEvidence.state,
      verdict: releaseEvidence.releaseVerdict,
      ready: releaseEvidence.releaseReady,
      evidence: evidenceLabel,
      evidence_sha256: releaseEvidence.evidenceSha256,
      source_snapshot_sha256: sourceAfter.sha256,
      source_stable: sourceAfter.sha256 === sourceBefore.sha256,
      evidence_source_snapshot_sha256: releaseEvidence.evidenceSourceSnapshot,
      evidence_copies: evidenceCopies
    }
  }, null, 2)}\n`);
  return 0;
}

const invokedDirectly = typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  process.exitCode = await main();
}

export {
  parseArgs,
  readReleaseEvidence,
  releaseNotes,
  releaseEvidenceLabel,
  bindReleaseEvidenceSource,
  writeReleaseEvidenceCopies,
  installDocument,
  sharedOutputOverlapsSourceTree as outputOverlapsSourceTree
};
