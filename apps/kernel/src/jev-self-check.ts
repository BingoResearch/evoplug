/**
 * The `setup jev` self-check, shared by the local bridge and the running
 * kernel.
 *
 * It lives in its own module on purpose: `cli-execute.ts` (part of the serve
 * bundle) must not import `local-cli.ts`, because `local-cli.ts` imports
 * `main.js`. That reverse edge makes the kernel bundler inline the previous
 * bundle into the next one, doubling the artifact size on every incremental
 * build.
 */

import { newId, toJsonValue, type JsonValue } from "@evoplug/core";
import { normalizeJevAuthorizationHeader } from "@evoplug/kernel";
import { jevRouteSupported, type JevWireOption } from "./configure-input.js";
import { createHostFeedbackIntentModel } from "./feedback-intent-model.js";

export interface JevSelfCheckInput {
  readonly endpoint: string;
  readonly model: string;
  readonly credential: string | null;
  readonly wire?: JevWireOption;
}

/**
 * Maps a self-check failure code to the user-facing cause. Authentication and
 * availability stay separate so the setup report can tell the user to fix the
 * key instead of retrying an outage.
 */
function selfCheckFailureDetail(code: string): { reason: string; message: string } {
  switch (code) {
    case "E_REVIEW_BACKEND_AUTH":
      return {
        reason: "credential_rejected",
        message: "Jev 拒绝了凭据：key 无效、已过期或没有该模型的权限"
      };
    case "E_REVIEW_BACKEND_UNAVAILABLE":
      return {
        reason: "backend_unavailable",
        message: "Jev 服务不可用，或返回了 2xx 以外的错误状态码"
      };
    case "E_REVIEW_BACKEND_TIMEOUT":
      return {
        reason: "backend_timeout",
        message: "Jev 请求在自检超时时间内没有返回"
      };
    default:
      return {
        reason: "self_check_failed",
        message: "Jev 自检失败，详见 code 与 stage"
      };
  }
}

/**
 * Sends one real classification request through the same wire `serve` uses.
 * It is a diagnostic: a failed self-check never rolls back a persisted key or
 * profile, but it is reported so the host command can tell the user.
 */
export async function runJevSelfCheck(input: JevSelfCheckInput): Promise<JsonValue> {
  const credential = input.credential;
  // An empty credential is "not configured", never an empty `Bearer ` header.
  if (credential === null || credential.length === 0) {
    return toJsonValue({ status: "skipped", reason: "credential_unavailable" });
  }
  let url: URL;
  try {
    url = new URL(input.endpoint);
  } catch {
    return toJsonValue({ status: "failed", reason: "endpoint_invalid" });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return toJsonValue({ status: "failed", reason: "endpoint_invalid" });
  }
  const route = url.pathname;
  const provider = input.wire === "feedback_json" || !jevRouteSupported(route)
    ? "typesafe"
    : "openrouter";
  const created = createHostFeedbackIntentModel({
    backend: {
      provider,
      base_url: url.origin,
      route,
      requested_model: input.model,
      credential_ref: "self-check"
    },
    transport: {
      credentials: {
        async resolve(): Promise<{ authorization_header: string }> {
          // Same normalization as the `serve` resolver: a credential that
          // already carries `Bearer` must not be prefixed twice.
          return { authorization_header: normalizeJevAuthorizationHeader(credential) };
        }
      },
      http: {
        async request(request): Promise<{ status: number; body: Uint8Array }> {
          const response = await fetch(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            signal: request.signal
          });
          return {
            status: response.status,
            body: new Uint8Array(await response.arrayBuffer())
          };
        }
      },
      allowed_hosts: [url.hostname]
    }
  });
  if (created.status === "blocked") {
    return toJsonValue({ status: "blocked", reason: created.reason });
  }
  const reply = await created.model.classify({
    event_id: newId("ev"),
    candidate_kinds: ["correction"],
    content: "evoplug jev self-check"
  });
  if (!reply.ok) {
    const detail = selfCheckFailureDetail(reply.error.code);
    return toJsonValue({
      status: "failed",
      code: reply.error.code,
      stage: reply.error.stage,
      reason: detail.reason,
      message: detail.message
    });
  }
  return toJsonValue({
    status: "ok",
    kind: reply.value === null ? null : reply.value.kind
  });
}
