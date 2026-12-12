/**
 * Internal content-addressed blob writer shared by the ledger text face and
 * artifact capture.
 *
 * The storage package owns the CAS write. This module owns only the metadata
 * row that makes the frozen bytes resolvable through the FND source port. It
 * deliberately does not write `blob_ref`: a ledger requirement statement has
 * an owner row, while an artifact capture has no synthetic owner type. The
 * ledger composition adds its legacy requirement reference after `putText`.
 */

import type { ErrorEnvelope, Hash, Result, SourceRef } from "@evoplug/core";
import { formatSourceRef, makeErrorEnvelope, ok } from "@evoplug/core";
import type { BlobStore, SqliteConnection } from "@evoplug/storage";

import { fieldError, internalError } from "./errors.js";

export interface BlobWriteResult {
  readonly source_ref: SourceRef;
  readonly content_hash: Hash;
  readonly byte_length: number;
}

export interface BlobWritePort {
  putText(text: string): Promise<Result<BlobWriteResult, ErrorEnvelope>>;
  putBytes(bytes: Uint8Array): Promise<Result<BlobWriteResult, ErrorEnvelope>>;
}

export interface BlobWriteDeps {
  readonly connection: Pick<SqliteConnection, "prepare">;
  readonly blob_store: Pick<BlobStore, "put">;
  readonly now: () => number;
}

export function createBlobWritePort(deps: BlobWriteDeps): BlobWritePort {
  async function putBytes(bytes: Uint8Array): Promise<Result<BlobWriteResult, ErrorEnvelope>> {
    const stored = await deps.blob_store.put(bytes);
    if (!stored.ok) return stored;
    const formatted = formatSourceRef({
      scheme: "blob",
      locator: stored.value.hash,
      start: 0,
      end: bytes.byteLength
    });
    if (!formatted.ok) return formatted;
    const sourceRef: SourceRef = formatted.value;
    let existing: { readonly byte_length: number; readonly relative_path: string } | undefined;
    try {
      existing = deps.connection
        .prepare<{ byte_length: number; relative_path: string }>(
          "SELECT byte_length, relative_path FROM blob WHERE blob_hash = :blob_hash"
        )
        .get({ blob_hash: stored.value.hash });
    } catch {
      return {
        ok: false,
        status: "rejected",
        error: internalError("kernel.blob_metadata_read_failed")
      };
    }
    if (
      existing !== undefined &&
      (existing.byte_length !== stored.value.byte_length ||
        existing.relative_path !== stored.value.relative_path)
    ) {
      return {
        ok: false,
        status: "conflict",
        error: makeErrorEnvelope({
          code: "E_CONFLICT",
          category: "conflict",
          message_key: "error.e_conflict",
          stage: "blob_metadata",
          retryable: false,
          side_effect: "none",
          details: { kind: "field", path: "blob", rule: "metadata_mismatch" }
        })
      };
    }
    try {
      deps.connection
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
          now: deps.now()
        });
    } catch {
      return {
        ok: false,
        status: "rejected",
        error: internalError("kernel.blob_metadata_write_failed")
      };
    }
    return ok({
      source_ref: sourceRef,
      content_hash: stored.value.hash,
      byte_length: bytes.byteLength
    });
  }

  return {
    putText: async (text) => {
      const bytes = new TextEncoder().encode(text);
      if (bytes.byteLength === 0) {
        return { ok: false, status: "rejected", error: fieldError("text", "non_empty") };
      }
      return putBytes(bytes);
    },
    putBytes
  };
}
