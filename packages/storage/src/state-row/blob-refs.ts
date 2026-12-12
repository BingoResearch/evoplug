/**
 * Private storage helper: the blob closure declared by a typed state row.
 *
 * Paths come only from the generated `blob_ref_paths` registry. The supported
 * syntax is intentionally narrow:
 *   - `source_ref` / `/source_ref`: one string column
 *   - `source_refs_json[*]`: one JSON-array text column
 *   - `/assertions_json#/[*]/observed_ref`: structured path into JSON text
 *
 * Non-blob refs (for example `journal://`) keep their previous behaviour and
 * contribute no hash. A `blob://` value must parse with the existing SourceRef
 * parser and carry a canonical hash; otherwise the whole operation fails
 * closed.
 */

import {
  compareUtf8,
  isHash,
  isRecord,
  parseSourceRef,
  type ErrorEnvelope,
  type Hash,
  type Result
} from "@evoplug/core";
import { isUnknownFact } from "@evoplug/core/host";

import { fieldDetails, storageError } from "../errors.js";
import { findRegistration } from "./registry.js";

interface BlobPath {
  readonly column: string;
  readonly arrayColumn: boolean;
  readonly segments: readonly string[];
}

function parseBlobPath(path: string): BlobPath | null {
  let body = path.startsWith("/") ? path.slice(1) : path;
  const hashIndex = body.indexOf("#");
  let head = hashIndex === -1 ? body : body.slice(0, hashIndex);
  const tail = hashIndex === -1 ? "" : body.slice(hashIndex + 1);
  let arrayColumn = false;
  if (head.endsWith("[*]")) {
    arrayColumn = true;
    head = head.slice(0, -3);
  }
  if (head.length === 0 || head.includes("/")) return null;
  const segments = tail.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment.includes("[") && segment !== "[*]") return null;
  }
  return { column: head, arrayColumn, segments };
}

function collectStrings(
  value: unknown,
  segments: readonly string[],
  out: string[]
): boolean {
  if (segments.length === 0) {
    if (typeof value === "string") {
      out.push(value);
      return true;
    }
    // A legal UnknownFact is the declared alternate for a ref-shaped field
    // (for example `stable_boundary.stable_predicate_ref`). It carries no
    // blob; any other object remains malformed.
    if (isUnknownFact(value)) return true;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== "string") return false;
        out.push(item);
      }
      return true;
    }
    return false;
  }
  const segment = segments[0];
  if (segment === undefined) return true;
  const rest = segments.slice(1);
  if (segment === "[*]") {
    if (value === undefined || value === null) return true;
    if (!Array.isArray(value)) return false;
    for (const item of value) {
      if (!collectStrings(item, rest, out)) return false;
    }
    return true;
  }
  if (!isRecord(value)) {
    if (value === undefined || value === null) return true;
    return false;
  }
  if (!(segment in value)) return true;
  return collectStrings(value[segment], rest, out);
}

function hashOf(ref: string, path: string): Result<Hash | null, ErrorEnvelope> {
  if (!ref.startsWith("blob://")) return { ok: true, status: "ok", value: null };
  const parsed = parseSourceRef(ref);
  if (!parsed.ok) return parsed;
  if (parsed.value.scheme !== "blob" || !isHash(parsed.value.locator)) {
    return {
      ok: false,
      status: "rejected",
      error: storageError({
        code: "E_SOURCE_HASH",
        stage: "storage.state_row",
        details: fieldDetails(path, "blob_hash"),
        message_key: "error.source_ref_invalid"
      })
    };
  }
  return { ok: true, status: "ok", value: parsed.value.locator };
}

function malformed(path: string, rule: string): Result<readonly Hash[], ErrorEnvelope> {
  return {
    ok: false,
    status: "rejected",
    error: storageError({
      code: "E_STORAGE_CORRUPT",
      stage: "storage.state_row",
      details: fieldDetails(path, rule),
      message_key: "error.storage.corrupt"
    })
  };
}

/**
 * Collects the sorted, unique blob hashes declared by one typed row.
 *
 * Unregistered schemas and `blob_ref_paths: []` return an empty closure.
 */
export function collectStateRowBlobHashes(
  rowSchema: string,
  row: Readonly<Record<string, unknown>>
): Result<readonly Hash[], ErrorEnvelope> {
  const registration = findRegistration(rowSchema);
  if (registration === null || registration.blob_ref_paths.length === 0) {
    return { ok: true, status: "ok", value: [] };
  }
  const refs: string[] = [];
  for (const path of registration.blob_ref_paths) {
    const parsedPath = parseBlobPath(path);
    if (parsedPath === null) return malformed(`registry.blob_ref_paths.${path}`, "syntax");
    const column = row[parsedPath.column];
    if (column === undefined || column === null) continue;
    if (parsedPath.arrayColumn || parsedPath.segments.length > 0) {
      if (typeof column !== "string") {
        return malformed(`${rowSchema}.${parsedPath.column}`, "json_text");
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(column) as unknown;
      } catch {
        return malformed(`${rowSchema}.${parsedPath.column}`, "json_text");
      }
      if (parsedPath.arrayColumn) {
        if (!Array.isArray(parsedJson)) {
          return malformed(`${rowSchema}.${parsedPath.column}`, "array");
        }
        for (const item of parsedJson) {
          if (typeof item !== "string") {
            return malformed(`${rowSchema}.${parsedPath.column}`, "string_items");
          }
          refs.push(item);
        }
        if (parsedPath.segments.length > 0) {
          if (!collectStrings(parsedJson, parsedPath.segments, refs)) {
            return malformed(`registry.blob_ref_paths.${path}`, "shape");
          }
        }
        continue;
      }
      if (!collectStrings(parsedJson, parsedPath.segments, refs)) {
        return malformed(`registry.blob_ref_paths.${path}`, "shape");
      }
      continue;
    }
    if (typeof column !== "string") {
      return malformed(`${rowSchema}.${parsedPath.column}`, "string");
    }
    refs.push(column);
  }
  const hashes = new Set<Hash>();
  for (const ref of refs) {
    const hash = hashOf(ref, `${rowSchema}.blob_ref`);
    if (!hash.ok) return hash;
    if (hash.value !== null) hashes.add(hash.value);
  }
  return {
    ok: true,
    status: "ok",
    value: [...hashes].sort(compareUtf8)
  };
}
