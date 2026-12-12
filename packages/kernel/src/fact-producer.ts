/**
 * Post-ingest StateFact producer (DD-FND-074, design §3.2).
 *
 * The frozen `EventDraft` schema carries no fact payload, so `event.ingest`
 * never writes `state_fact`. This module is the post-commit producer that
 * turns already-normalized tool and message events into the ledger's actual
 * state line:
 *
 *   - a successful write/edit/patch tool emits one `observed` artifact fact
 *     bound to the safe relative path and, when the payload carries the whole
 *     file content, its content hash; the write trigger is then applied to
 *     older facts through `FactService.applyArtifactChange`;
 *   - a shell command emits one `observed` execution fact with the command and
 *     the normalized exit status; a whitelist-matched test command additionally
 *     emits a `/2` verification so `reproducible_error` and `stable_recovery`
 *     can observe it;
 *   - a model completion claim or a checked todo only becomes `claim`. It is
 *     never verified and never promoted.
 *
 * The producer reads the matching `tool.call` straight from `event_log`; on
 * the seven adapters the normalized tool event carries `tool_name` and
 * `arguments_json` (call) plus `status` and `content` (result). No adapter
 * normalizes a raw process exit code, so `status="ok"` is the available "exit
 * 0" fact and `status="error"` the "non-zero" fact; `status="unknown"` yields
 * no verification.
 *
 * Every fact write goes through `FactService`, i.e. the journal-backed state
 * row port. The producer is idempotent: each produced fact carries
 * `producer_event_id` in its canonical value, and a replay of the same
 * committed event is recognized and skipped.
 */

import { isAbsolute, relative } from "node:path";

import {
  canonicalJsonText,
  err,
  formatSourceRef,
  hashUtf8,
  isId,
  makeErrorEnvelope,
  ok,
  toJsonValue,
  type ErrorEnvelope,
  type Id,
  type JsonValue,
  type Result,
  type SourceRef,
  type VersionBinding
} from "@evoplug/core";
import { FactService, isSafeRelativePath, type LedgerPorts } from "@evoplug/ledger";
import type { SqlRow, SqliteConnection } from "@evoplug/storage";

import type { CommittedHostEvent } from "./online-pipeline.js";

/* ------------------------------------------------------------------ */
/* Public contract                                                     */
/* ------------------------------------------------------------------ */

export interface FactProducerDeps {
  readonly connection: SqliteConnection;
  readonly ledger: LedgerPorts;
  /**
   * Optional shared fact service. The default composition creates one service
   * on the same FND writer and passes it here so artifact capture and the
   * producer observe one instance; legacy callers omit it and keep the
   * self-created default.
   */
  readonly facts?: Pick<FactService, "recordFact" | "verifyFact" | "applyArtifactChange">;
  readonly now: () => number;
  readonly on_error?: (error: ErrorEnvelope) => void;
  readonly on_produced?: (info: {
    readonly event_type: string;
    readonly fact_key: string;
    readonly subject: string;
    readonly truth_state: "claim" | "observed" | "verified" | "contradicted";
  }) => void;
  readonly on_diagnostic?: (message: string) => void;
}

export interface FactProducer {
  onCommitted(event: CommittedHostEvent): Promise<void>;
  drain(): Promise<void>;
}

const PRODUCER_METHOD_ID = "evoplug.test_command";
const PRODUCER_METHOD_VERSION = "1";
const PRODUCER_RULE_VERSION = "1";

const PRODUCER_METHOD_REF = {
  schema_version: "rsi.method_ref/1" as const,
  method_id: PRODUCER_METHOD_ID,
  method_version: PRODUCER_METHOD_VERSION,
  rule_version: PRODUCER_RULE_VERSION
};

/* ------------------------------------------------------------------ */
/* Tool vocabulary                                                     */
/* ------------------------------------------------------------------ */

/**
 * Shell tools across the seven hosts. Names are compared lower-cased and as a
 * whole token, so a wordy tool like `read_file` cannot match `file`.
 */
const SHELL_TOOLS = new Set<string>([
  "bash",
  "shell",
  "sh",
  "zsh",
  "terminal",
  "run_command",
  "run_terminal_cmd",
  "execute_bash",
  "execute_command",
  "local_shell",
  "exec",
  "command",
  "powershell",
  "pwsh"
]);

/** Tools that write a whole file and normally carry its full content. */
const WRITE_TOOLS = new Set<string>([
  "write",
  "write_file",
  "writefile",
  "create_file",
  "createfile",
  "file_write",
  "notebookwrite",
  "notebook_write",
  "save_file"
]);

/** Tools that mutate a file without exposing the complete new content. */
const EDIT_TOOLS = new Set<string>([
  "edit",
  "multiedit",
  "multi_edit",
  "edit_file",
  "editfile",
  "file_edit",
  "str_replace_editor",
  "str_replace_based_edit_tool",
  "apply_patch",
  "applypatch",
  "patch",
  "notebookedit",
  "notebook_edit",
  "insert",
  "replace"
]);

const TODO_TOOLS = new Set<string>([
  "todowrite",
  "todo_write",
  "todos",
  "write_todos",
  "update_plan",
  "plan"
]);

const PATH_KEYS: readonly string[] = [
  "file_path",
  "filePath",
  "path",
  "notebook_path",
  "target_file",
  "filename",
  "file"
];

const CONTENT_KEYS: readonly string[] = ["content", "file_text", "fileText", "new_content"];

const COMMAND_KEYS: readonly string[] = ["command", "cmd", "script", "command_line", "commandLine"];

/* ------------------------------------------------------------------ */
/* Test-command whitelist                                              */
/* ------------------------------------------------------------------ */

interface TestCommandMatch {
  readonly runner: string;
}

interface RunnerRule {
  readonly runner: string;
  readonly pattern: RegExp;
}

/**
 * Deterministic test-command whitelist. Matching runs after shell control
 * operators are split, so `echo pytest` never counts: the rule must match the
 * opening tokens of one command segment.
 */
const RUNNER_RULES: readonly RunnerRule[] = [
  { runner: "pytest", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:uv|poetry|pipenv)\s+run\s+)?(?:python[0-9.]*\s+-m\s+)?(?:pytest|py\.test)\b/ },
  { runner: "npm", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:npm|npx)\s+(?:run\s+)?test\b/ },
  { runner: "pnpm", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*pnpm\s+(?:run\s+)?test\b/ },
  { runner: "yarn", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*yarn\s+(?:run\s+)?test\b/ },
  { runner: "bun", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*bun\s+(?:run\s+)?test\b/ },
  { runner: "vitest", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:npx\s+)?vitest\b/ },
  { runner: "jest", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:npx\s+)?jest\b/ },
  { runner: "mocha", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:npx\s+)?mocha\b/ },
  { runner: "node-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*node\s+--test\b/ },
  { runner: "go-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*go\s+test\b/ },
  { runner: "cargo-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*cargo\s+(?:test|nextest\s+run)\b/ },
  { runner: "make-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*make\s+(?:test|check|ci)\b/ },
  { runner: "dotnet-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*dotnet\s+test\b/ },
  { runner: "maven-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:mvn|mvnw)\s+(?:-\S+\s+)*(?:test|verify)\b/ },
  { runner: "gradle-test", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:gradle|\.\/gradlew)\s+(?:-\S+\s+)*test\b/ },
  { runner: "rspec", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:bundle\s+exec\s+)?rspec\b/ },
  { runner: "phpunit", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:vendor\/bin\/)?phpunit\b/ },
  { runner: "tox", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*tox\b/ },
  { runner: "nox", pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*nox\b/ }
];

/** Splits a shell command on the operators that start a new command. */
function commandSegments(command: string): readonly string[] {
  return command
    .split(/\n|&&|\|\||;|\|/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function stripLeadingNoise(segment: string): string {
  let text = segment.replace(/^(?:sudo\s+|time\s+|timeout\s+\S+\s+|env\s+)+/, "");
  // An argv array joins to `bash -lc <command>`; unwrap the interpreter.
  text = text.replace(/^(?:bash|sh|zsh|dash)\s+-[A-Za-z]*c\s+/, "");
  text = text.replace(/^cmd(?:\.exe)?\s+\/c\s+/i, "");
  // A leading `cd dir &&` was already split; a leading `(` or `{` is a group.
  text = text.replace(/^[({]+\s*/, "");
  return text.trimStart();
}

export function matchTestCommand(command: string): TestCommandMatch | null {
  for (const segment of commandSegments(command)) {
    const normalized = stripLeadingNoise(segment);
    for (const rule of RUNNER_RULES) {
      if (rule.pattern.test(normalized)) {
        return { runner: rule.runner };
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Write detection for shell commands                                  */
/* ------------------------------------------------------------------ */

interface ShellWrite {
  readonly subject: string;
  readonly artifact_version: string | null;
  readonly operation: "redirect" | "tee" | "sed" | "cp" | "mv" | "rm";
}

const SAFE_SHELL_TARGET = /^[A-Za-z0-9._/-]+$/;

/** Resolves an absolute host path against the normalized tool `cwd`. */
function relativeToCwd(path: string, cwd: string | null): string | null {
  if (isSafeRelativePath(path)) return path;
  if (cwd === null || !isAbsolute(path) || !isAbsolute(cwd)) return null;
  const rel = relative(cwd, path);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
  const normalized = rel.split(/[\\/]/).join("/");
  return isSafeRelativePath(normalized) ? normalized : null;
}

function shellWriteTarget(token: string, cwd: string | null): string | null {
  const cleaned = token.replace(/^["']|["']$/g, "");
  if (cleaned.length === 0 || cleaned.startsWith("-")) return null;
  if (!SAFE_SHELL_TARGET.test(cleaned) && !isAbsolute(cleaned)) return null;
  return relativeToCwd(cleaned, cwd);
}

/**
 * Recognizes only deterministic file-mutating shapes. The produced fact binds
 * `artifact_version=null`: a shell redirection does not prove the bytes that
 * ended up on disk, so staleness reports a coverage gap instead of guessing.
 */
export function shellWrites(command: string, cwd: string | null = null): readonly ShellWrite[] {
  const writes: ShellWrite[] = [];
  const seen = new Set<string>();
  const push = (subject: string | null, operation: ShellWrite["operation"]): void => {
    if (subject === null || seen.has(subject)) return;
    seen.add(subject);
    writes.push({ subject, artifact_version: null, operation });
  };

  for (const segment of commandSegments(command)) {
    const tokens = segment.split(/\s+/).filter((token) => token.length > 0);
    // `cmd > file` / `cmd >> file`
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === ">" || token === ">>" || token?.endsWith(">")) {
        const target =
          token === ">" || token === ">>"
            ? tokens[index + 1]
            : token === undefined
              ? undefined
              : token.slice(token.lastIndexOf(">") + 1) || tokens[index + 1];
        push(target === undefined ? null : shellWriteTarget(target, cwd), "redirect");
      }
    }
    const head = stripLeadingNoise(segment);
    const words = head.split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) continue;
    const program = (words[0] ?? "").replace(/^.*\//, "");
    if (program === "tee") {
      for (const word of words.slice(1)) {
        if (!word.startsWith("-")) push(shellWriteTarget(word, cwd), "tee");
      }
    } else if (program === "sed" && words.some((word) => word === "-i" || word.startsWith("-i"))) {
      const last = words[words.length - 1];
      push(last === undefined ? null : shellWriteTarget(last, cwd), "sed");
    } else if (program === "cp" || program === "mv") {
      const last = words[words.length - 1];
      push(last === undefined ? null : shellWriteTarget(last, cwd), program);
    } else if (program === "rm") {
      for (const word of words.slice(1)) {
        if (!word.startsWith("-")) push(shellWriteTarget(word, cwd), "rm");
      }
    }
  }
  return writes;
}

/* ------------------------------------------------------------------ */
/* Payload and row access                                              */
/* ------------------------------------------------------------------ */

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function firstString(record: Rec | null, keys: readonly string[]): string | null {
  if (record === null) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** Whole-file content may legitimately be the empty string (truncation). */
function firstContent(record: Rec | null, keys: readonly string[]): string | null {
  if (record === null) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return null;
}

/**
 * Shell tools normalize their argv either as one string or as an array of
 * strings (`["bash","-lc","pnpm test"]`). Both are already-normalized JSON; the
 * array is joined without re-interpreting the host payload.
 */
function commandOf(record: Rec | null, keys: readonly string[]): string | null {
  if (record === null) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      const parts = value as readonly string[];
      if (parts.length > 0) return parts.join(" ");
    }
  }
  return null;
}

function decodeText(content: { readonly encoding: string; readonly data: string }): string {
  if (content.encoding === "base64") {
    try {
      return Buffer.from(content.data, "base64").toString("utf8");
    } catch {
      return content.data;
    }
  }
  return content.data;
}

interface EventLogRow extends SqlRow {
  readonly event_id: string;
  readonly event_type: string;
  readonly task_id: string | null;
  readonly branch_id: string | null;
  readonly input_epoch: number | null;
  readonly goal_version: string | null;
  readonly config_version: string | null;
  readonly watermark: number;
  readonly session_id: string;
  readonly content_ref: string | null;
  readonly content_hash: string | null;
  readonly content_bytes: number | null;
  readonly payload_text: string;
  readonly commit_seq: number;
}

function readEventRow(
  connection: SqliteConnection,
  eventId: string
): EventLogRow | undefined {
  return connection
    .prepare<EventLogRow>(
      `SELECT event_id, event_type, task_id, branch_id, input_epoch, goal_version,
              config_version, watermark, session_id, content_ref, content_hash,
              content_bytes, payload_text, commit_seq
         FROM event_log
        WHERE event_id = :event_id`
    )
    .get({ event_id: eventId });
}

function findCallEvent(
  connection: SqliteConnection,
  sessionId: string,
  toolCallId: string,
  beforeCommitSeq: number
): EventLogRow | undefined {
  return connection
    .prepare<EventLogRow>(
      `SELECT event_id, event_type, task_id, branch_id, input_epoch, goal_version,
              config_version, watermark, session_id, content_ref, content_hash,
              content_bytes, payload_text, commit_seq
         FROM event_log
        WHERE session_id = :session_id
          AND event_type = 'tool.call'
          AND json_extract(payload_text, '$.tool_call_id') = :tool_call_id
          AND commit_seq < :before_commit_seq
        ORDER BY commit_seq DESC
        LIMIT 1`
    )
    .get({
      session_id: sessionId,
      tool_call_id: toolCallId,
      before_commit_seq: beforeCommitSeq
    });
}

function parsePayload(text: string): Rec | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function contentRefOf(row: EventLogRow): SourceRef | null {
  const value = row.content_ref;
  if (value === null || !/^(?:journal|blob):\/\//.test(value)) return null;
  return value as SourceRef;
}

function journalEventRef(row: EventLogRow): SourceRef | null {
  if (!isId(row.event_id, "ev")) return null;
  const byteLength = Math.max(1, row.content_bytes ?? row.payload_text.length ?? 1);
  const formatted = formatSourceRef({
    scheme: "journal",
    locator: row.event_id,
    start: 0,
    end: byteLength
  });
  return formatted.ok ? formatted.value : null;
}

/**
 * A fact produced from this event before the producer materialized a blob
 * envelope carries the old `journal:` provenance. The journal row has no
 * content, so that ref is unreadable. It cannot be repaired in place and a
 * fresh blob ref must not add a second row for the same event.
 */
function hasLegacyProducerFact(
  connection: SqliteConnection,
  binding: VersionBinding,
  eventId: string
): boolean {
  const prefix = `journal://${eventId}#bytes=`;
  const row = connection
    .prepare<{ present: number }>(
      `SELECT 1 AS present
         FROM state_fact
        WHERE task_id = :task_id AND branch_id = :branch_id
          AND substr(producer_ref, 1, length(:prefix)) = :prefix
        LIMIT 1`
    )
    .get({ task_id: binding.task_id, branch_id: binding.branch_id, prefix });
  return row !== undefined;
}

function legacyProducerReplayError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_CONFLICT",
    category: "conflict",
    message_key: "error.e_conflict",
    stage: "fact_producer",
    retryable: false,
    side_effect: "none",
    details: { kind: "field", path: "producer_ref", rule: "legacy_journal_replay" }
  });
}

/**
 * Provenance for a fact produced from a committed event.
 *
 * Events that carry journal content keep the existing `journal:` identity. A
 * `tool.call` normally has no `content_ref` at all, so its event row cannot
 * satisfy the journal binding. For those, freeze the immutable event identity
 * and its exact stored payload into a content-addressed blob and use the
 * source port's returned UTF-8 range. The envelope is provenance for the
 * committed call, not an artifact capture receipt or a claim about disk bytes.
 */
async function producerEventRef(
  connection: SqliteConnection,
  binding: VersionBinding,
  row: EventLogRow,
  blobs: LedgerPorts["blobs"]
): Promise<Result<SourceRef | null, ErrorEnvelope>> {
  if (row.content_ref !== null) {
    return ok(journalEventRef(row));
  }
  if (hasLegacyProducerFact(connection, binding, row.event_id)) {
    return err(legacyProducerReplayError());
  }
  const envelope = canonicalJsonText(
    toJsonValue({
      event_id: row.event_id,
      payload_text: row.payload_text
    })
  );
  const stored = await blobs.putText(envelope);
  if (!stored.ok) return stored;
  return ok(stored.value.source_ref);
}

function factDedupeHit(
  connection: SqliteConnection,
  binding: VersionBinding,
  producerRef: SourceRef,
  kind: string,
  subject: string
): {
  readonly fact_id: Id<"fact">;
  readonly truth_state: string;
  readonly artifact_version: string | null;
  readonly row_version: number;
} | null {
  const row = connection
    .prepare<{
      fact_id: string;
      truth_state: string;
      artifact_version: string | null;
      row_version: number;
    }>(
      `SELECT fact_id, truth_state, artifact_version, row_version
         FROM state_fact
        WHERE task_id = :task_id AND branch_id = :branch_id
          AND producer_ref = :producer_ref AND kind = :kind AND subject = :subject
        LIMIT 1`
    )
    .get({
      task_id: binding.task_id,
      branch_id: binding.branch_id,
      producer_ref: producerRef,
      kind,
      subject
    });
  if (row === undefined) return null;
  return {
    fact_id: row.fact_id as Id<"fact">,
    truth_state: row.truth_state,
    artifact_version: row.artifact_version,
    row_version: Number(row.row_version)
  };
}

function hasVerification(connection: SqliteConnection, factId: string): boolean {
  const row = connection
    .prepare<{ present: number }>(
      "SELECT 1 AS present FROM fact_verification WHERE fact_id = :fact_id LIMIT 1"
    )
    .get({ fact_id: factId });
  return row !== undefined;
}

interface ArtifactSnapshotEntry {
  readonly subject: string;
  readonly artifact_version: string;
}

/**
 * The version every artifact subject currently carries on the branch.
 *
 * A test runs against the worktree it finds, not against "whatever file was
 * written last". Selecting one branch-global latest version attributed an
 * unrelated write to a test and then let that write stale it. Recording one
 * entry per subject gives the test a real scope: the snapshot below is built
 * from exactly these entries, and a later write only supersedes tests whose
 * recorded scope contains the written subject.
 */
function currentArtifactSnapshot(
  connection: SqliteConnection,
  binding: VersionBinding
): ArtifactSnapshotEntry[] {
  const rows = connection
    .prepare<{ subject: string; artifact_version: string }>(
      `SELECT subject, artifact_version
         FROM state_fact
        WHERE task_id = :task_id AND branch_id = :branch_id
          AND artifact_version IS NOT NULL
          AND kind IN ('code','interface_contract','diff')
          AND stale = 0
        ORDER BY subject ASC, observed_at DESC, rowid DESC`
    )
    .all({ task_id: binding.task_id, branch_id: binding.branch_id });
  const latest = new Map<string, string>();
  for (const row of rows) {
    // The first row per subject is its most recently observed version.
    if (!latest.has(row.subject)) latest.set(row.subject, row.artifact_version);
  }
  return [...latest.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([subject, artifact_version]) => ({ subject, artifact_version }));
}

/**
 * The single version a test fact can carry. A worktree whose subjects all sit
 * at one version is that version. Mixed versions have no single artifact
 * version, so a deterministic hash of the subject/version pairs identifies the
 * snapshot without pretending to be any one file's hash.
 */
function snapshotArtifactVersion(entries: readonly ArtifactSnapshotEntry[]): string | null {
  if (entries.length === 0) return null;
  const versions = new Set(entries.map((entry) => entry.artifact_version));
  if (versions.size === 1) return entries[0]?.artifact_version ?? null;
  return hashUtf8(canonicalJsonText(toJsonValue(
    entries.map((entry) => ({
      subject: entry.subject,
      artifact_version: entry.artifact_version
    }))
  )));
}

function parseTestedArtifacts(valueText: string): ArtifactSnapshotEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueText);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const tested = parsed["tested_artifacts"];
  if (!Array.isArray(tested)) return [];
  const entries: ArtifactSnapshotEntry[] = [];
  for (const item of tested) {
    if (!isRecord(item)) continue;
    const subject = item["subject"];
    const version = item["artifact_version"];
    if (typeof subject === "string" && typeof version === "string") {
      entries.push({ subject, artifact_version: version });
    }
  }
  return entries;
}

/**
 * Test facts whose recorded scope contains a changed subject at a different
 * version. A test's own subject is the test command, so the artifact write
 * cannot reach it by subject; the write trigger adds these test subjects
 * explicitly.
 *
 * `changed` maps each written subject to its new version, or `null` when the
 * new version is unknown (any previous version is superseded).
 */
function supersededTestSubjects(
  connection: SqliteConnection,
  binding: VersionBinding,
  changed: ReadonlyMap<string, string | null>
): string[] {
  if (changed.size === 0) return [];
  const rows = connection
    .prepare<{ subject: string; value: string }>(
      `SELECT subject, value
         FROM state_fact
        WHERE task_id = :task_id AND branch_id = :branch_id
          AND kind = 'test' AND stale = 0`
    )
    .all({ task_id: binding.task_id, branch_id: binding.branch_id });
  const superseded = new Set<string>();
  for (const row of rows) {
    const stale = parseTestedArtifacts(row.value).some((entry) => {
      if (!changed.has(entry.subject)) return false;
      const next = changed.get(entry.subject);
      return next === null || next === undefined || entry.artifact_version !== next;
    });
    if (stale) superseded.add(row.subject);
  }
  return [...superseded].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/* ------------------------------------------------------------------ */
/* Value construction                                                 */
/* ------------------------------------------------------------------ */

interface FactValue {
  readonly schema_version: string;
  readonly [key: string]: JsonValue;
}

function factValue(input: FactValue): string {
  return canonicalJsonText(toJsonValue(input));
}

function normalizeFailureSignature(output: string): string {
  const stripped = output
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errorish = stripped.find((line) =>
    /(?:error|fail|exception|panic|traceback|assert)/i.test(line)
  );
  const seed = (errorish ?? stripped[0] ?? "test failed")
    // Timing, durations, absolute paths and addresses differ between two runs
    // of the same defect; normalize them so the signature can group them.
    .replace(/0x[0-9a-f]+/gi, "0x")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|sec|seconds?)\b/gi, "TIME")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][0-9:.]+Z?\b/g, "TIME")
    .replace(/[A-Za-z]:\\[^\s:]+/g, "PATH")
    .replace(/(?:\.{0,2}\/)[^\s:]+/g, "PATH")
    .toLowerCase();
  return hashUtf8(seed);
}

const COMPLETION_TEXT = /(?:已完成|完成了|已经完成|已修复|修复完成|全部通过|测试通过)|\b(?:done|completed|finished|all tests? pass(?:ed)?|fixed)\b/i;
const CHECKED_TODO = /\[[xX]\]/;

/* ------------------------------------------------------------------ */
/* Producer                                                           */
/* ------------------------------------------------------------------ */

export function createFactProducer(deps: FactProducerDeps): FactProducer {
  const service = deps.facts ?? new FactService(deps.ledger);
  const pending = new Set<Promise<void>>();
  /**
   * Fact production is ordered: an event's artifact version must reflect the
   * writes committed before it, not the order the post-commit hooks happen to
   * run in. The fanout starts hooks concurrently, so serialize here.
   */
  let chain: Promise<void> = Promise.resolve();

  function report(error: ErrorEnvelope): void {
    try {
      deps.on_error?.(error);
    } catch {
      // Diagnostics only.
    }
  }

  function note(message: string): void {
    try {
      deps.on_diagnostic?.(message);
    } catch {
      // Diagnostics only.
    }
  }

  async function record(
    factKey: string,
    subject: string,
    kind: "code" | "diff" | "result" | "test" | "message",
    value: Record<string, JsonValue>,
    draft: {
      readonly binding: VersionBinding;
      readonly truth_state: "claim" | "observed";
      readonly source_ref: SourceRef;
      readonly producer_ref: SourceRef;
      readonly artifact_version: string | null;
    }
  ): Promise<{
    readonly fact_id: Id<"fact">;
    readonly row_version: number;
    readonly replayed: boolean;
  } | null> {
    const hit = factDedupeHit(
      deps.connection,
      draft.binding,
      draft.producer_ref,
      kind,
      subject
    );
    if (hit !== null) {
      note(`fact.replay:${factKey}`);
      return {
        fact_id: hit.fact_id,
        row_version: hit.row_version,
        replayed: true
      };
    }
    const result = await service.recordFact({
      schema_version: "rsi.state_fact_draft/1",
      binding: draft.binding,
      kind,
      subject,
      value: factValue({
        schema_version: `rsi.fact_value/${kind}/1`,
        ...value
      }),
      truth_state: draft.truth_state,
      source_ref: draft.source_ref,
      producer_ref: draft.producer_ref,
      artifact_version: draft.artifact_version,
      observed_at: deps.now()
    });
    if (!result.ok) {
      report(result.error);
      return null;
    }
    deps.on_produced?.({
      event_type: kind,
      fact_key: factKey,
      subject,
      truth_state: draft.truth_state
    });
    return {
      fact_id: result.value.fact_id,
      row_version: result.value.row_version,
      replayed: false
    };
  }

  async function verifyTest(input: {
    readonly event: CommittedHostEvent;
    readonly fact_id: Id<"fact">;
    readonly artifact_version: string | null;
    readonly pass: boolean;
    readonly verifierRef: SourceRef;
    readonly verifierId: string;
    readonly toolCallId: string;
    readonly expectedRowVersion: number;
  }): Promise<void> {
    const result = await service.verifyFact({
      schema_version: "rsi.verify_fact/1",
      fact_id: input.fact_id,
      session_id: input.event.receipt.session_id as Id<"sess">,
      trigger_event_id: input.event.receipt.event_id as Id<"ev">,
      expected_row_version: input.expectedRowVersion,
      binding: input.event.binding,
      verifier_ref: input.verifierRef,
      verifier_id: input.verifierId,
      verifier_kind: "test",
      method_ref: PRODUCER_METHOD_REF,
      reservation_ids: [],
      requirement_ids: [],
      proposition_ids: [],
      effect: input.pass ? "supports" : "violates",
      artifact_version: input.artifact_version,
      source_ids: [hashUtf8(input.toolCallId)],
      source_refs: [input.verifierRef],
      result: input.pass ? "verified" : "contradicted"
    });
    if (!result.ok) {
      report(result.error);
      return;
    }
    deps.on_produced?.({
      event_type: "test",
      fact_key: "verify",
      subject: input.toolCallId,
      truth_state: input.pass ? "verified" : "contradicted"
    });
  }

  async function produceToolResult(event: CommittedHostEvent): Promise<void> {
    const payload = event.draft.payload;
    if (payload.kind !== "tool.result") return;
    const eventRow = readEventRow(deps.connection, event.receipt.event_id);
    if (eventRow === undefined) return;
    const callRow = findCallEvent(
      deps.connection,
      event.receipt.session_id,
      payload.tool_call_id,
      eventRow.commit_seq
    );
    if (callRow === undefined) {
      note(`fact.call_missing:${payload.tool_call_id}`);
      return;
    }
    const callPayload = parsePayload(callRow.payload_text);
    const toolName = asString(callPayload?.["tool_name"]);
    if (toolName === null) return;
    const tool = toolName.toLowerCase();
    const args = isRecord(callPayload?.["arguments_json"])
      ? (callPayload?.["arguments_json"] as Rec)
      : null;
    const binding = event.binding;
    const status = payload.status;
    const resultRef = contentRefOf(eventRow);
    if (resultRef === null) {
      note(`fact.source_ref_missing:${payload.tool_call_id}`);
      return;
    }
    // Provenance is materialized only when this event will actually produce a
    // fact. Read-only or ignored tool results must not create call envelopes.
    let producerRefPromise: Promise<Result<SourceRef | null, ErrorEnvelope>> | null = null;
    const producerRefForFact = async (): Promise<SourceRef | null> => {
      producerRefPromise ??= producerEventRef(
        deps.connection,
        binding,
        callRow,
        deps.ledger.blobs
      );
      const result = await producerRefPromise;
      if (!result.ok) {
        report(result.error);
        return null;
      }
      if (result.value === null) {
        note(`fact.source_ref_missing:${payload.tool_call_id}`);
        return null;
      }
      return result.value;
    };
    const callId = String(eventRow.event_id);

    /* ----------------------------- writes ---------------------------- */

    if (WRITE_TOOLS.has(tool) || EDIT_TOOLS.has(tool)) {
      if (status !== "ok") return;
      // `str_replace_editor` also serves read-only `view` calls.
      if (tool === "str_replace_editor" && asString(args?.["command"]) === "view") return;
      const cwd = asString(callPayload?.["cwd"]);
      const rawPath = firstString(args, PATH_KEYS);
      if (rawPath === null) {
        note(`fact.write_path_missing:${tool}`);
        return;
      }
      const relativePath = relativeToCwd(rawPath, cwd);
      const wholeContent =
        tool === "str_replace_editor" && asString(args?.["command"]) !== "create"
          ? null
          : firstContent(args, CONTENT_KEYS);
      const artifactVersion = wholeContent === null ? null : hashUtf8(wholeContent);
      const subject = relativePath ?? rawPath;
      const factKey = `write:${subject}`;
      const factKind = relativePath !== null && artifactVersion !== null ? "code" : "diff";
      // An unknown content hash cannot become a claimed artifact version.
      // Test facts still refer to the pre-write state, so they are superseded
      // either by the new hash or, when the hash is unknown, by an
      // event-scoped marker that only invalidates the older test facts.
      const supersedingVersion = artifactVersion ?? `ev:${event.receipt.event_id}`;
      const changed = new Map<string, string | null>([[subject, artifactVersion]]);
      const observed = [
        { subject, artifact_version: artifactVersion },
        ...supersededTestSubjects(deps.connection, binding, changed).map(
          (testSubject) => ({
            subject: testSubject,
            artifact_version: supersedingVersion
          })
        )
      ];

      const producerRef = await producerRefForFact();
      if (producerRef === null) return;
      const applied = await service.applyArtifactChange({
        binding,
        trigger_event_id: event.receipt.event_id as Id<"ev">,
        cause: "artifact_write",
        observed
      });
      if (!applied.ok) report(applied.error);
      if (applied.ok) {
        for (const gap of applied.value.coverage_gaps) {
          note(`fact.coverage_gap:artifact_write:${gap.fact_id}:${gap.reason}`);
        }
      }

      await record(factKey, subject, factKind, {
        path: subject,
        artifact_version: artifactVersion,
        operation: tool,
        ...(relativePath === null ? { relative_path: false } : {}),
        ...(artifactVersion === null ? { version_known: false } : {})
      }, {
        binding,
        truth_state: "observed",
        source_ref: resultRef,
        producer_ref: producerRef,
        artifact_version: artifactVersion
      });
      return;
    }

    /* -------------------------- execution --------------------------- */

    if (SHELL_TOOLS.has(tool)) {
      const command = commandOf(args, COMMAND_KEYS);
      if (command === null) {
        note(`fact.command_missing:${tool}`);
        return;
      }
      const rawExitCode = typeof payload.exit_code === "number" ? payload.exit_code : null;
      if (status === "unknown" && rawExitCode === null) {
        note(`fact.exit_status_unknown:${tool}`);
        return;
      }
      const exitCode = rawExitCode ?? (status === "ok" ? 0 : 1);
      const pass = exitCode === 0;
      const producerRef = await producerRefForFact();
      if (producerRef === null) return;
      const cwd = asString(callPayload?.["cwd"]);
      const test = matchTestCommand(command);
      const output = decodeText(payload.content);
      const snapshot = currentArtifactSnapshot(deps.connection, binding);
      const artifactVersion = snapshotArtifactVersion(snapshot);

      if (test !== null) {
        const subject = `test:${test.runner}:${command}`;
        const signature = pass
          ? "pass"
          : normalizeFailureSignature(`${String(exitCode)}\n${output}`);
        const factKey = `test:${test.runner}`;
        // The previous run is historical once this run executes against a new
        // artifact version. Invalidating it here is safe because the signal
        // detectors use the historical read (stale test facts included).
        const supersedingVersion = artifactVersion ?? `ev:${event.receipt.event_id}`;
        const applied = await service.applyArtifactChange({
          binding,
          trigger_event_id: event.receipt.event_id as Id<"ev">,
          cause: "test_executed",
          observed: [{ subject, artifact_version: supersedingVersion }]
        });
        if (!applied.ok) report(applied.error);
        const testedArtifacts = snapshot.map((entry) => ({
          subject: entry.subject,
          artifact_version: entry.artifact_version
        }));
        // A run at a known snapshot is test evidence with an explicit empty
        // assertion mapping. A run with no snapshot is only a tool report: it
        // must not invent a snapshot identity or TestEvidence.
        const recorded =
          artifactVersion === null
            ? await record(factKey, subject, "message", {
                message_status: "observed",
                origin: "tool",
                command,
                runner: test.runner,
                exit_code: exitCode,
                outcome: pass ? "pass" : "fail",
                failure_signature: signature,
                tested_artifacts: testedArtifacts
              }, {
                binding,
                truth_state: "observed",
                source_ref: resultRef,
                producer_ref: producerRef,
                artifact_version: null
              })
            : await record(factKey, subject, "test", {
                command,
                runner: test.runner,
                exit_code: exitCode,
                outcome: pass ? "pass" : "fail",
                failure_signature: signature,
                tested_snapshot: artifactVersion,
                tested_artifacts: testedArtifacts,
                artifact_version: artifactVersion,
                assertions: [],
                not_covered: []
              }, {
                binding,
                truth_state: "observed",
                source_ref: resultRef,
                producer_ref: producerRef,
                artifact_version: artifactVersion
              });
        if (recorded !== null) {
          // A replayed event whose verification already committed must not
          // re-freeze a payload at a new `verified_at` and hit the
          // idempotency conflict.
          if (recorded.replayed && hasVerification(deps.connection, recorded.fact_id)) {
            return;
          }
          await verifyTest({
            event,
            fact_id: recorded.fact_id,
            artifact_version: artifactVersion,
            pass,
            verifierRef: resultRef,
            verifierId: `test:${test.runner}:${hashUtf8(command).slice(0, 16)}`,
            toolCallId: callId,
            expectedRowVersion: recorded.row_version
          });
        }
        return;
      }

      const subject = `exec:${command}`;
      const factKey = `exec:${hashUtf8(command)}`;
      await record(factKey, subject, "result", {
        command,
        exit_code: exitCode,
        outcome: pass ? "pass" : "fail"
      }, {
        binding,
        truth_state: "observed",
        source_ref: resultRef,
        producer_ref: producerRef,
        artifact_version: null
      });

      const writes = shellWrites(command, cwd);
      if (writes.length > 0) {
        const supersedingVersion = `ev:${event.receipt.event_id}`;
        const changed = new Map<string, string | null>();
        for (const write of writes) changed.set(write.subject, write.artifact_version);
        const applied = await service.applyArtifactChange({
          binding,
          trigger_event_id: event.receipt.event_id as Id<"ev">,
          cause: "artifact_write",
          observed: [
            ...writes.map((write) => ({
              subject: write.subject,
              artifact_version: write.artifact_version
            })),
            ...supersededTestSubjects(deps.connection, binding, changed).map(
              (testSubject) => ({
                subject: testSubject,
                artifact_version: supersedingVersion
              })
            )
          ]
        });
        if (!applied.ok) report(applied.error);
        if (applied.ok) {
          for (const gap of applied.value.coverage_gaps) {
            note(`fact.coverage_gap:shell_write:${gap.fact_id}:${gap.reason}`);
          }
        }
        for (const write of writes) {
          await record(`write:${write.subject}`, write.subject, "diff", {
            path: write.subject,
            artifact_version: null,
            operation: write.operation,
            version_known: false
          }, {
            binding,
            truth_state: "observed",
            source_ref: resultRef,
            producer_ref: producerRef,
            artifact_version: null
          });
        }
      }
      return;
    }

    /* --------------------------- claims ----------------------------- */

    if (TODO_TOOLS.has(tool) && status === "ok") {
      const items = Array.isArray(args?.["todos"])
        ? (args?.["todos"] as unknown[])
        : Array.isArray(args?.["items"])
          ? (args?.["items"] as unknown[])
          : Array.isArray(args?.["plan"])
            ? (args?.["plan"] as unknown[])
            : [];
      const completed = items.filter((item) => {
        if (!isRecord(item)) return false;
        const itemStatus = asString(item["status"])?.toLowerCase();
        return (
          item["completed"] === true ||
          itemStatus === "completed" ||
          itemStatus === "done"
        );
      });
      if (completed.length === 0) return;
      const producerRef = await producerRefForFact();
      if (producerRef === null) return;
      const summary = completed.map((item) => canonicalJsonText(toJsonValue(item))).join("\n");
      const factKey = `claim:todo:${hashUtf8(summary)}`;
      await record(factKey, "claim:todo", "message", {
        claim: "todo_completed",
        count: completed.length,
        kinds: "todo"
      }, {
        binding,
        truth_state: "claim",
        source_ref: resultRef,
        producer_ref: producerRef,
        artifact_version: null
      });
    }
  }

  async function produceAgentMessage(event: CommittedHostEvent): Promise<void> {
    const payload = event.draft.payload;
    if (payload.kind !== "agent.message") return;
    if (payload.phase !== "final" && payload.phase !== "assistant") return;
    const text = decodeText(payload.content);
    if (!COMPLETION_TEXT.test(text) && !CHECKED_TODO.test(text)) return;
    const eventRow = readEventRow(deps.connection, event.receipt.event_id);
    if (eventRow === undefined) return;
    const sourceRef = contentRefOf(eventRow);
    const producerRefResult = await producerEventRef(
      deps.connection,
      event.binding,
      eventRow,
      deps.ledger.blobs
    );
    if (!producerRefResult.ok) {
      report(producerRefResult.error);
      return;
    }
    const producerRef = producerRefResult.value;
    if (sourceRef === null || producerRef === null) return;
    const claimKind = CHECKED_TODO.test(text) && !COMPLETION_TEXT.test(text) ? "todo" : "completion";
    const factKey = `claim:message:${claimKind}:${hashUtf8(text)}`;
    await record(
      factKey,
      `claim:${claimKind}`,
      "message",
      {
        claim: claimKind,
        excerpt_hash: hashUtf8(text.slice(0, 512)),
        checked_todo: CHECKED_TODO.test(text)
      },
      {
        binding: event.binding,
        truth_state: "claim",
        source_ref: sourceRef,
        producer_ref: producerRef,
        artifact_version: null
      }
    );
  }

  async function produce(event: CommittedHostEvent): Promise<void> {
    if (event.receipt.duplicate) return;
    const kind = event.draft.payload.kind;
    if (kind === "tool.result") {
      await produceToolResult(event);
      return;
    }
    if (kind === "agent.message") {
      await produceAgentMessage(event);
    }
  }

  function onCommitted(event: CommittedHostEvent): Promise<void> {
    const work = chain
      .then(() => produce(event))
      .catch(() => undefined)
      .finally(() => {
        pending.delete(work);
      });
    chain = work;
    pending.add(work);
    return work;
  }

  async function drain(): Promise<void> {
    while (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
  }

  return { onCommitted, drain };
}
