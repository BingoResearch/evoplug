/**
 * Durable frame locator.
 *
 * The locator is derived metadata for the bounded source lookup. It stores the
 * segment and byte offset where one committed frame begins. The journal bytes,
 * `commit_record` and `journal_state` remain authoritative; a missing locator
 * is a cache miss that falls back to the existing bounded era scan, while a
 * present but inconsistent locator fails closed.
 */

import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";

import { canonicalJsonText, type ErrorEnvelope, type Hash, type Result } from "@evoplug/core";

import { fieldDetails, storageError } from "../errors.js";
import { isHash, sha256Text } from "../hash.js";
import type { SqlRow, StatementSource } from "../types.js";
import { decodeJournalFrame } from "./frame.js";
import {
  frameEventRecords,
  journalFrameMemberCount,
  journalPayloadJson,
  payloadBlobHashes
} from "./payload.js";
import type { JournalFramePayload } from "./payload.js";
import type { JournalFrameRecord } from "./reader.js";

/** One durable frame location. All members of a batch frame share this row. */
export interface FrameLocatorRow extends SqlRow {
  readonly journal_id: string;
  readonly first_commit_seq: number;
  readonly member_count: number;
  readonly frame_bytes: number;
  readonly frame_payload_hash: string;
  readonly relative_path: string;
  readonly frame_offset: number;
  readonly updated_at: number;
}

export interface FrameLocatorInput {
  readonly journal_id: string;
  readonly first_commit_seq: number;
  readonly member_count: number;
  readonly frame_bytes: number;
  readonly frame_payload_hash: Hash;
  readonly relative_path: string;
  readonly frame_offset: number;
  readonly updated_at: number;
}

export interface FrameLocatorCoverage {
  readonly first_commit_seq: number | null;
  readonly last_commit_seq: number | null;
  readonly rows: number;
  readonly gaps: number;
}

function locatorError(path: string, rule: string): ErrorEnvelope {
  return storageError({
    code: "E_STORAGE_CORRUPT",
    stage: "storage.journal_locator",
    details: fieldDetails(path, rule),
    side_effect: "none"
  });
}

function schemaError(path: string, rule: string): ErrorEnvelope {
  return storageError({
    code: "E_SCHEMA",
    stage: "storage.journal_locator",
    details: fieldDetails(path, rule),
    side_effect: "none"
  });
}

/**
 * True when a durable path is safe relative to its explicit journal base.
 * Absolute paths, empty segments, `.`/`..` and NUL are refused. The basename
 * must be a standard journal segment; the caller's base is not inferred here.
 */
const JOURNAL_SEGMENT_NAME = /^journal-\d{6}\.rsij$/;

/** True when the final path component is a standard journal segment name. */
export function isJournalSegmentPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return JOURNAL_SEGMENT_NAME.test(normalized.slice(normalized.lastIndexOf("/") + 1));
}

export function isSafeFrameLocatorPath(path: string): boolean {
  if (path.length === 0 || path.includes("\0")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return false;
  const parts = path.replaceAll("\\", "/").split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..") && isJournalSegmentPath(path);
}

/**
 * SHA-256 of the canonical frame payload bytes. This is the frame-level
 * payload hash, not a member event's frozen `payload_hash`.
 */
export function journalFramePayloadHash(payload: JournalFramePayload): Hash {
  return sha256Text(canonicalJsonText(journalPayloadJson(payload)));
}

/** Inserts or replaces the locator row for one frame. */
export function recordFrameLocator(source: StatementSource, input: FrameLocatorInput): void {
  source
    .prepare(
      `INSERT INTO journal_frame_locator (
         journal_id, first_commit_seq, member_count, frame_bytes,
         frame_payload_hash, relative_path, frame_offset, updated_at
       ) VALUES (
         :journal_id, :first_commit_seq, :member_count, :frame_bytes,
         :frame_payload_hash, :relative_path, :frame_offset, :updated_at
       )
       ON CONFLICT(journal_id, first_commit_seq) DO UPDATE SET
         member_count = excluded.member_count,
         frame_bytes = excluded.frame_bytes,
         frame_payload_hash = excluded.frame_payload_hash,
         relative_path = excluded.relative_path,
         frame_offset = excluded.frame_offset,
         updated_at = excluded.updated_at`,
    )
    .run({
      journal_id: input.journal_id,
      first_commit_seq: input.first_commit_seq,
      member_count: input.member_count,
      frame_bytes: input.frame_bytes,
      frame_payload_hash: input.frame_payload_hash,
      relative_path: input.relative_path,
      frame_offset: input.frame_offset,
      updated_at: input.updated_at
    });
}

/**
 * Looks up the newest frame locator that starts at or before `commitSeq`.
 * A syntactically valid row that does not cover the requested member is a
 * cache miss (`ok(null)`), so the caller may use the bounded fallback.
 * A malformed row is a typed failure and must not fall back.
 */
export function readFrameLocator(
  source: StatementSource,
  journalId: string,
  commitSeq: number,
): Result<FrameLocatorRow | null, ErrorEnvelope> {
  if (!Number.isSafeInteger(commitSeq) || commitSeq < 1) {
    return { ok: false, status: "rejected", error: schemaError("commit_seq", "positive_safe_integer") };
  }
  const row = source
    .prepare<FrameLocatorRow>(
      `SELECT journal_id, first_commit_seq, member_count, frame_bytes,
              frame_payload_hash, relative_path, frame_offset, updated_at
         FROM journal_frame_locator
        WHERE journal_id = :journal_id AND first_commit_seq <= :commit_seq
        ORDER BY first_commit_seq DESC
        LIMIT 1`,
    )
    .get({ journal_id: journalId, commit_seq: commitSeq });
  if (row === null || row === undefined) return { ok: true, status: "ok", value: null };

  const first = Number(row.first_commit_seq);
  const members = Number(row.member_count);
  const bytes = Number(row.frame_bytes);
  const offset = Number(row.frame_offset);
  if (row.journal_id !== journalId) return { ok: false, status: "rejected", error: locatorError("journal_id", "mismatch") };
  if (!Number.isSafeInteger(first) || first < 1) return { ok: false, status: "rejected", error: locatorError("first_commit_seq", "positive_safe_integer") };
  if (!Number.isSafeInteger(members) || members < 1 || members > 256) return { ok: false, status: "rejected", error: locatorError("member_count", "one_to_256") };
  if (!Number.isSafeInteger(bytes) || bytes < 1) return { ok: false, status: "rejected", error: locatorError("frame_bytes", "positive_safe_integer") };
  if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, status: "rejected", error: locatorError("frame_offset", "non_negative_safe_integer") };
  if (!isHash(row.frame_payload_hash)) return { ok: false, status: "rejected", error: locatorError("frame_payload_hash", "sha256") };
  if (!isSafeFrameLocatorPath(row.relative_path)) return { ok: false, status: "rejected", error: locatorError("relative_path", "safe_relative_path") };
  if (commitSeq < first || commitSeq >= first + members) {
    return { ok: true, status: "ok", value: null };
  }
  return { ok: true, status: "ok", value: row };
}

/** Reads locator coverage without treating a gap as success. */
export function readFrameLocatorCoverage(
  source: StatementSource,
  journalId: string,
): FrameLocatorCoverage {
  const rows = source
    .prepare<{ first_commit_seq: number; member_count: number }>(
      `SELECT first_commit_seq, member_count
         FROM journal_frame_locator
        WHERE journal_id = :journal_id
        ORDER BY first_commit_seq ASC`,
    )
    .all({ journal_id: journalId });
  if (rows.length === 0) {
    return { first_commit_seq: null, last_commit_seq: null, rows: 0, gaps: 0 };
  }
  let first = Number(rows[0]!.first_commit_seq);
  let last = 0;
  let previousEnd: number | null = null;
  let gaps = 0;
  for (const row of rows) {
    const start = Number(row.first_commit_seq);
    const end = start + Number(row.member_count) - 1;
    if (previousEnd !== null && start !== previousEnd + 1) gaps += 1;
    previousEnd = end;
    first = Math.min(first, start);
    last = Math.max(last, end);
  }
  return { first_commit_seq: first, last_commit_seq: last, rows: rows.length, gaps };
}

/** True when locator rows exactly cover `base_commit_seq + 1 .. last`. */
export function frameLocatorCoverageComplete(
  coverage: FrameLocatorCoverage,
  baseCommitSeq: number,
  lastCommitSeq: number,
): boolean {
  if (lastCommitSeq <= baseCommitSeq) return coverage.rows === 0 && coverage.gaps === 0;
  return (
    coverage.gaps === 0 &&
    coverage.rows > 0 &&
    coverage.first_commit_seq === baseCommitSeq + 1 &&
    coverage.last_commit_seq === lastCommitSeq
  );
}

/** Removes locator rows outside the trusted sequence window. */
export function deleteFrameLocatorsOutside(
  source: StatementSource,
  journalId: string,
  baseCommitSeq: number,
  lastCommitSeq: number,
): void {
  source
    .prepare(
      `DELETE FROM journal_frame_locator
        WHERE journal_id = :journal_id
          AND (first_commit_seq <= :base_commit_seq
               OR first_commit_seq + member_count - 1 > :last_commit_seq)`,
    )
    .run({
      journal_id: journalId,
      base_commit_seq: baseCommitSeq,
      last_commit_seq: lastCommitSeq
    });
}

/**
 * Resolves a locator row to one existing journal file inside `journalBaseDirectory`.
 *
 * `journalBaseDirectory` is the exact trusted base used to form
 * `journal_state.relative_path` and to join the real journal file. Default
 * writers pass `layout.journal_dir`; borrowed writers pass the base they
 * already supplied for `relative_path`. The function never infers a different
 * root from the locator row. The resolved path must stay inside this base.
 * Symlinks, `..`, non-journal basenames and a frame range outside the file are
 * typed failures.
 */
export function resolveFrameLocatorPath(
  journalBaseDirectory: string,
  row: FrameLocatorRow,
): Result<{ readonly path: string; readonly size: number }, ErrorEnvelope> {
  if (!isSafeFrameLocatorPath(row.relative_path)) {
    return { ok: false, status: "rejected", error: locatorError("relative_path", "safe_relative_path") };
  }
  let baseReal: string;
  let fileReal: string;
  let size: number;
  try {
    baseReal = realpathSync(resolve(journalBaseDirectory));
    fileReal = realpathSync(resolve(baseReal, row.relative_path));
    const stat = statSync(fileReal);
    if (!stat.isFile()) {
      return { ok: false, status: "rejected", error: locatorError("relative_path", "not_a_file") };
    }
    if (!JOURNAL_SEGMENT_NAME.test(basename(fileReal))) {
      return { ok: false, status: "rejected", error: locatorError("relative_path", "not_a_journal_segment") };
    }
    size = stat.size;
  } catch {
    return { ok: false, status: "rejected", error: locatorError("relative_path", "unresolvable") };
  }
  const rel = relative(baseReal, fileReal);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, status: "rejected", error: locatorError("relative_path", "symlink_escape") };
  }
  const offset = Number(row.frame_offset);
  const bytes = Number(row.frame_bytes);
  if (offset + bytes > size) {
    return { ok: false, status: "rejected", error: locatorError("frame_offset", "outside_file") };
  }
  return { ok: true, status: "ok", value: { path: fileReal, size } };
}

/** Removes every locator row of one era; used only by an aged-prefix rebuild. */
export function deleteFrameLocators(source: StatementSource, journalId: string): void {
  source
    .prepare("DELETE FROM journal_frame_locator WHERE journal_id = :journal_id")
    .run({ journal_id: journalId });
}

/**
 * Validates a locator against a `JournalFrameRecord` that was already decoded
 * from real raw bytes by `lookupJournalFrame` (or by recovery).
 *
 * This is the single kernel-facing validation: it checks the exact file
 * offset, raw frame payload hash, commit span, target event ordinal and the
 * existing `commit_record` member hash. The caller does not re-encode a
 * payload or read bytes by hand. A wrong hint is a typed failure.
 */
export function validateFrameLocatorRecord(input: {
  readonly source: StatementSource;
  readonly journal_id: string;
  readonly locator: FrameLocatorRow;
  readonly target: { readonly commit_seq: number; readonly event_id: string };
  readonly frame: JournalFrameRecord;
}): Result<JournalFrameRecord, ErrorEnvelope> {
  const { locator, target, frame } = input;
  if (locator.journal_id !== input.journal_id) {
    return { ok: false, status: "rejected", error: locatorError("journal_id", "mismatch") };
  }
  if (frame.file_offset !== Number(locator.frame_offset)) {
    return { ok: false, status: "rejected", error: locatorError("frame_offset", "hint_frame_mismatch") };
  }
  if (frame.commit_seq !== Number(locator.first_commit_seq)) {
    return { ok: false, status: "rejected", error: locatorError("first_commit_seq", "hint_frame_mismatch") };
  }
  if (frame.commit_seq_span !== Number(locator.member_count)) {
    return { ok: false, status: "rejected", error: locatorError("member_count", "hint_frame_mismatch") };
  }
  if (frame.frame_bytes !== Number(locator.frame_bytes)) {
    return { ok: false, status: "rejected", error: locatorError("frame_bytes", "hint_frame_mismatch") };
  }
  if (frame.payload_hash !== locator.frame_payload_hash) {
    return { ok: false, status: "rejected", error: locatorError("frame_payload_hash", "hint_frame_mismatch") };
  }
  const ordinal = target.commit_seq - frame.commit_seq;
  if (ordinal < 0 || ordinal >= frame.commit_seq_span) {
    return { ok: false, status: "rejected", error: locatorError("target.commit_seq", "outside_frame_span") };
  }
  if (frame.event_ids[ordinal] !== target.event_id) {
    return { ok: false, status: "rejected", error: locatorError("target.event_id", "frame_ordinal_mismatch") };
  }
  const records = frameEventRecords(frame.payload);
  if (!records.ok) {
    return { ok: false, status: "rejected", error: locatorError("frame.payload", records.error.reason) };
  }
  const member = records.value[ordinal];
  if (member === undefined || member.event_id !== target.event_id) {
    return { ok: false, status: "rejected", error: locatorError("target.event_id", "frame_ordinal_mismatch") };
  }
  const committed = input.source
    .prepare<{
      event_id: string;
      payload_hash: string;
    }>(
      `SELECT event_id, payload_hash
         FROM commit_record
        WHERE journal_id = :journal_id AND commit_seq = :commit_seq`,
    )
    .get({ journal_id: input.journal_id, commit_seq: target.commit_seq });
  if (committed === null || committed === undefined) {
    return { ok: false, status: "rejected", error: locatorError("commit_record", "missing_member") };
  }
  if (committed.event_id !== member.event_id || committed.payload_hash !== member.payload_hash) {
    return { ok: false, status: "rejected", error: locatorError("commit_record", "member_hash_mismatch") };
  }
  return { ok: true, status: "ok", value: frame };
}

/**
 * Raw-byte validator for callers that genuinely hold exactly one frame.
 * It reuses `validateFrameLocatorRecord`; kernel lookup should pass the
 * record returned by `lookupJournalFrame` to that function instead.
 */
export function validateFrameLocatorHint(input: {
  readonly source: StatementSource;
  readonly journal_id: string;
  readonly locator: FrameLocatorRow;
  readonly target: { readonly commit_seq: number; readonly event_id: string };
  readonly frame_bytes: Uint8Array;
}): Result<JournalFrameRecord, ErrorEnvelope> {
  const { locator, target } = input;
  if (input.frame_bytes.byteLength !== Number(locator.frame_bytes)) {
    return { ok: false, status: "rejected", error: locatorError("frame_bytes", "hint_length_mismatch") };
  }
  const decoded = decodeJournalFrame(input.frame_bytes, 0, Number(locator.frame_offset));
  if (!decoded.ok) {
    return { ok: false, status: "rejected", error: locatorError("frame", decoded.error.reason) };
  }
  const frame = decoded.value;
  const records = frameEventRecords(frame.payload);
  if (!records.ok) {
    return { ok: false, status: "rejected", error: locatorError("frame.payload", records.error.reason) };
  }
  return validateFrameLocatorRecord({
    source: input.source,
    journal_id: input.journal_id,
    locator,
    target,
    frame: {
      file_offset: Number(locator.frame_offset),
      frame_bytes: frame.frame_bytes,
      payload_len: frame.header.payload_len,
      commit_seq: frame.header.commit_seq,
      commit_seq_span: journalFrameMemberCount(frame.payload),
      payload: frame.payload,
      payload_hash: frame.payload_hash,
      event_ids: records.value.map((record) => record.event_id),
      blob_hashes: payloadBlobHashes(frame.payload)
    }
  });
}
