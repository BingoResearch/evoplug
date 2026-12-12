/**
 * HOST JSON-string member materialization.
 *
 * Adapters that compute a text SourceRef for a JSON string member point at the
 * escaped token contents because the raw payload stores them inside the outer
 * JSON. This pure helper decodes only that exact raw-blob span; it never
 * changes SourceRef semantics and never parses already-resolved source text.
 */

import { parseSourceRef, type SourceRef } from "@evoplug/core";

export interface HostTextMaterializationInput {
  readonly ref: SourceRef;
  readonly raw_canonical_ref: SourceRef;
  readonly raw_media_type: "text/plain;charset=utf-8" | "application/json" | "application/octet-stream";
  readonly raw_bytes: Readonly<Uint8Array>;
  readonly resolved_bytes: Readonly<Uint8Array>;
}

function quoteAt(bytes: Readonly<Uint8Array>, index: number): boolean {
  return bytes[index] === 0x22;
}

function quoteEscaped(bytes: Readonly<Uint8Array>, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && bytes[cursor] === 0x5c; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

export function materializeJsonStringMember(
  input: HostTextMaterializationInput
): string | null {
  const requested = parseSourceRef(input.ref);
  const canonical = parseSourceRef(input.raw_canonical_ref);
  if (!requested.ok || !canonical.ok) return null;
  if (
    input.raw_media_type !== "application/json" ||
    requested.value.scheme !== "blob" ||
    canonical.value.scheme !== "blob" ||
    requested.value.locator !== canonical.value.locator ||
    canonical.value.start !== 0 ||
    canonical.value.end !== input.raw_bytes.byteLength ||
    requested.value.start < canonical.value.start + 1 ||
    requested.value.end <= requested.value.start ||
    requested.value.end >= input.raw_bytes.byteLength ||
    requested.value.end > canonical.value.end
  ) {
    return null;
  }
  const start = requested.value.start;
  const end = requested.value.end;
  if (
    !quoteAt(input.raw_bytes, start - 1) ||
    !quoteAt(input.raw_bytes, end) ||
    quoteEscaped(input.raw_bytes, start - 1) ||
    quoteEscaped(input.raw_bytes, end)
  ) {
    return null;
  }
  const span = input.raw_bytes.subarray(start, end);
  if (span.byteLength !== input.resolved_bytes.byteLength) {
    return null;
  }
  for (let index = 0; index < span.byteLength; index += 1) {
    if (span[index] !== input.resolved_bytes[index]) return null;
  }
  let escaped: string;
  try {
    escaped = new TextDecoder("utf-8", { fatal: true }).decode(span);
  } catch {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(`"${escaped}"`);
    return typeof decoded === "string" ? decoded : null;
  } catch {
    return null;
  }
}
