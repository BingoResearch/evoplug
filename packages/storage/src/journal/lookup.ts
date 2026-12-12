/**
 * Bounded streaming lookup for one journal frame.
 *
 * The existing `scanJournalFile` API is unchanged. This lookup reads only the
 * frames it needs, validates every frame from its bytes (header, CRC, JSON,
 * payload and event ids), and returns NOT_FOUND only after the declared
 * segment range has been fully checked.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldMacrotask } from "node:timers/promises";
import { makeErrorEnvelope, type ErrorEnvelope, type Result } from "@evoplug/core";

import { fieldDetails, storageError } from "../errors.js";
import {
  JOURNAL_HEADER_BYTES,
  JOURNAL_MAX_PAYLOAD_BYTES,
  decodeJournalFrame,
  decodeJournalFrameHeader
} from "./frame.js";
import {
  frameEventRecords,
  journalFrameMemberCount,
  payloadBlobHashes
} from "./payload.js";
import type { JournalFrameRecord } from "./reader.js";

export interface JournalLookupSegment {
  readonly path: string;
  /** Trusted byte offset to start at; defaults to 0. */
  readonly start_offset?: number;
  /** Journal era identity for diagnostics only. */
  readonly journal_id?: string;
}

export interface JournalLookupBudget {
  readonly max_bytes: number;
  readonly max_frames: number;
  readonly deadline_ms: number;
  readonly signal?: AbortSignal;
}

export interface JournalLookupTarget {
  readonly commit_seq?: number;
  readonly event_id?: string;
}

export interface JournalLookupFound {
  readonly segment: {
    readonly path: string;
    readonly journal_id: string | null;
  };
  readonly frame: JournalFrameRecord;
}

const READ_CHUNK_BYTES = 64 * 1024;

function invalid(path: string, rule: string): ErrorEnvelope {
  return storageError({
    code: "E_SCHEMA",
    stage: "storage.journal_lookup",
    details: fieldDetails(path, rule),
    message_key: "error.schema"
  });
}

function corrupt(rule: string): ErrorEnvelope {
  return storageError({
    code: "E_STORAGE_CORRUPT",
    stage: "storage.journal_lookup",
    details: fieldDetails("journal.frame", rule),
    message_key: "error.storage.corrupt"
  });
}

function limitExceeded(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_INDEX_LIMIT_EXCEEDED",
    category: "capacity",
    message_key: "error.index.limit_exceeded",
    stage: "storage.journal_lookup",
    details: { kind: "none" }
  });
}

function cancelled(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_CANCELLED",
    category: "deadline",
    message_key: "error.cancelled",
    stage: "storage.journal_lookup",
    details: { kind: "none" }
  });
}

function deadlineError(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "E_DEADLINE_EXCEEDED",
    category: "deadline",
    message_key: "error.deadline.exceeded",
    stage: "storage.journal_lookup",
    details: { kind: "none" }
  });
}

function validCommitSeq(value: number | undefined): boolean {
  return value === undefined ? true : Number.isSafeInteger(value) && value >= 1;
}

function validateInput(
  segments: readonly JournalLookupSegment[],
  target: JournalLookupTarget,
  budget: JournalLookupBudget
): ErrorEnvelope | null {
  if (
    !Number.isSafeInteger(budget.max_bytes) ||
    budget.max_bytes < 0 ||
    !Number.isSafeInteger(budget.max_frames) ||
    budget.max_frames < 0 ||
    !Number.isSafeInteger(budget.deadline_ms) ||
    budget.deadline_ms < 0
  ) {
    return invalid("budget", "non_negative_safe_integer");
  }
  if (!validCommitSeq(target.commit_seq)) return invalid("target.commit_seq", "positive_safe_integer");
  if (target.event_id !== undefined && target.event_id.length === 0) {
    return invalid("target.event_id", "non_empty");
  }
  if (segments.length === 0) return invalid("segments", "non_empty");
  for (const segment of segments) {
    if (
      segment.start_offset !== undefined &&
      (!Number.isSafeInteger(segment.start_offset) || segment.start_offset < 0)
    ) {
      return invalid("segments.start_offset", "non_negative_safe_integer");
    }
  }
  if (target.commit_seq === undefined && target.event_id === undefined) {
    return invalid("target", "commit_seq_or_event_id");
  }
  return null;
}

interface SearchState {
  bytesRead: number;
  framesRead: number;
  previousCommitSeq: number;
  readonly seenEventIds: Set<string>;
}

interface Guard {
  (): ErrorEnvelope | null;
}

type ReadOutcome =
  | { readonly ok: true; readonly buffer: Buffer }
  | { readonly ok: false; readonly error: ErrorEnvelope };

async function readExact(fd: number, length: number, position: number, guard: Guard): Promise<ReadOutcome> {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const stopped = guard();
    if (stopped !== null) return { ok: false, error: stopped };
    await yieldMacrotask();
    const afterYield = guard();
    if (afterYield !== null) return { ok: false, error: afterYield };
    const chunkLength = Math.min(READ_CHUNK_BYTES, length - read);
    let chunk: number;
    try {
      chunk = readSync(fd, buffer, read, chunkLength, position + read);
    } catch {
      return { ok: false, error: corrupt("read") };
    }
    if (chunk === 0) return { ok: false, error: corrupt("short_read") };
    read += chunk;
    const after = guard();
    if (after !== null) return { ok: false, error: after };
  }
  return { ok: true, buffer };
}

interface SegmentScanInput {
  readonly fd: number;
  readonly size: number;
  readonly startOffset: number;
  readonly segment: JournalLookupSegment;
  readonly target: JournalLookupTarget;
  readonly budget: JournalLookupBudget;
  readonly state: SearchState;
  readonly guard: Guard;
}

async function scanSegment(input: SegmentScanInput): Promise<Result<JournalLookupFound | null, ErrorEnvelope>> {
  const { fd, size, segment, target, budget, state, guard } = input;
  let offset = input.startOffset;
  while (offset < size) {
    const loopStop = guard();
    if (loopStop !== null) return { ok: false, status: "rejected", error: loopStop };
    if (state.framesRead >= budget.max_frames) {
      return { ok: false, status: "rejected", error: limitExceeded() };
    }
    if (state.bytesRead + JOURNAL_HEADER_BYTES > budget.max_bytes) {
      return { ok: false, status: "rejected", error: limitExceeded() };
    }
    if (size - offset < JOURNAL_HEADER_BYTES) {
      return { ok: false, status: "rejected", error: corrupt("short_header") };
    }
    const headerBytes = await readExact(fd, JOURNAL_HEADER_BYTES, offset, guard);
    if (!headerBytes.ok) return { ok: false, status: "rejected", error: headerBytes.error };
    const header = decodeJournalFrameHeader(headerBytes.buffer, 0);
    if (!header.ok) return { ok: false, status: "rejected", error: corrupt(header.error.reason) };
    const payloadLen = header.value.payload_len;
    if (state.bytesRead + JOURNAL_HEADER_BYTES + payloadLen > budget.max_bytes) {
      return { ok: false, status: "rejected", error: limitExceeded() };
    }
    const frameBytes = JOURNAL_HEADER_BYTES + payloadLen;
    if (payloadLen > JOURNAL_MAX_PAYLOAD_BYTES || size - offset < frameBytes) {
      return { ok: false, status: "rejected", error: corrupt("short_payload") };
    }
    const payloadBytes = await readExact(fd, payloadLen, offset + JOURNAL_HEADER_BYTES, guard);
    if (!payloadBytes.ok) return { ok: false, status: "rejected", error: payloadBytes.error };
    state.bytesRead += frameBytes;
    const frameBytesAll = Buffer.concat([headerBytes.buffer, payloadBytes.buffer]);
    const decoded = decodeJournalFrame(frameBytesAll, 0, offset);
    if (!decoded.ok) return { ok: false, status: "rejected", error: corrupt(decoded.error.reason) };
    const frame = decoded.value;
    if (frame.header.commit_seq <= state.previousCommitSeq) {
      return { ok: false, status: "rejected", error: corrupt("commit_seq_regression") };
    }
    const records = frameEventRecords(frame.payload);
    if (!records.ok) return { ok: false, status: "rejected", error: corrupt("invalid_payload") };
    const eventIds: string[] = [];
    for (const record of records.value) {
      if (state.seenEventIds.has(record.event_id)) {
        return { ok: false, status: "rejected", error: corrupt("duplicate_event_id") };
      }
      state.seenEventIds.add(record.event_id);
      eventIds.push(record.event_id);
    }
    state.framesRead += 1;
    const span = journalFrameMemberCount(frame.payload);
    const record: JournalFrameRecord = {
      file_offset: offset,
      frame_bytes: frameBytes,
      payload_len: payloadLen,
      commit_seq: frame.header.commit_seq,
      commit_seq_span: span,
      payload: frame.payload,
      payload_hash: frame.payload_hash,
      event_ids: eventIds,
      blob_hashes: payloadBlobHashes(frame.payload)
    };
    const afterDecode = guard();
    if (afterDecode !== null) return { ok: false, status: "rejected", error: afterDecode };
    const seqMatch = target.commit_seq === undefined
      ? true
      : target.commit_seq >= record.commit_seq &&
        target.commit_seq < record.commit_seq + span;
    let eventMatch = true;
    if (target.event_id !== undefined) {
      if (target.commit_seq !== undefined) {
        const ordinal = target.commit_seq - record.commit_seq;
        eventMatch = eventIds[ordinal] === target.event_id;
      } else {
        eventMatch = eventIds.includes(target.event_id);
      }
    }
    if (seqMatch && eventMatch) {
      const beforeFound = guard();
      if (beforeFound !== null) return { ok: false, status: "rejected", error: beforeFound };
      return {
        ok: true,
        status: "ok",
        value: {
          segment: { path: segment.path, journal_id: segment.journal_id ?? null },
          frame: record
        }
      };
    }
    state.previousCommitSeq = record.commit_seq + span - 1;
    offset += frameBytes;
  }
  // An empty segment, or one whose frames were all inspected, is still a
  // bounded operation. The deadline/cancel guard runs before NOT_FOUND.
  const finalStop = guard();
  if (finalStop !== null) return { ok: false, status: "rejected", error: finalStop };
  return { ok: true, status: "ok", value: null };
}

async function lookupResult(input: {
  readonly segments: readonly JournalLookupSegment[];
  readonly target: JournalLookupTarget;
  readonly budget: JournalLookupBudget;
}): Promise<Result<JournalLookupFound | null, ErrorEnvelope>> {
  const inputError = validateInput(input.segments, input.target, input.budget);
  if (inputError !== null) return { ok: false, status: "rejected", error: inputError };

  const startedAt = performance.now();
  const state: SearchState = {
    bytesRead: 0,
    framesRead: 0,
    previousCommitSeq: 0,
    seenEventIds: new Set<string>()
  };
  const guard: Guard = () => {
    if (input.budget.signal?.aborted === true) return cancelled();
    if (performance.now() - startedAt >= input.budget.deadline_ms) return deadlineError();
    return null;
  };
  const initialStop = guard();
  if (initialStop !== null) return { ok: false, status: "rejected", error: initialStop };

  for (const segment of input.segments) {
    let fd: number;
    try {
      fd = openSync(segment.path, "r");
    } catch {
      return { ok: false, status: "rejected", error: corrupt("open") };
    }
    let size: number;
    let outcome: Result<JournalLookupFound | null, ErrorEnvelope> | null = null;
    try {
      try {
        size = fstatSync(fd).size;
      } catch {
        outcome = { ok: false, status: "rejected", error: corrupt("stat") };
        size = 0;
      }
      if (outcome === null) {
        const startOffset = segment.start_offset ?? 0;
        if (startOffset > size) {
          outcome = { ok: false, status: "rejected", error: corrupt("start_offset") };
        } else {
          try {
            outcome = await scanSegment({
              fd, size, startOffset, segment,
              target: input.target, budget: input.budget, state, guard
            });
          } catch {
            outcome = { ok: false, status: "rejected", error: corrupt("scan") };
          }
        }
      }
    } finally {
      try {
        closeSync(fd);
      } catch {
        if (outcome === null || outcome.ok) {
          outcome = { ok: false, status: "rejected", error: corrupt("close") };
        }
      }
    }
    if (outcome === null) {
      return { ok: false, status: "rejected", error: corrupt("close") };
    }
    if (!outcome.ok) return outcome;
    if (outcome.value !== null) return outcome;
    const between = guard();
    if (between !== null) return { ok: false, status: "rejected", error: between };
  }
  const finalStop = guard();
  if (finalStop !== null) return { ok: false, status: "rejected", error: finalStop };
  return { ok: true, status: "ok", value: null };
}

/**
 * Looks up one frame in the ordered segment list.
 *
 * NOT_FOUND (`ok(null)`) means every declared segment was checked and no frame
 * matched. Budget, cancel, read, CRC or malformed input return a typed error;
 * they never become a silent miss.
 */
export async function lookupJournalFrame(input: {
  readonly segments: readonly JournalLookupSegment[];
  readonly target: JournalLookupTarget;
  readonly budget: JournalLookupBudget;
}): Promise<Result<JournalLookupFound | null, ErrorEnvelope>> {
  return lookupResult(input);
}
