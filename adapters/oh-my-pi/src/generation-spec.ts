/**
 * Oh My Pi (OMP) non-interactive generation declaration (W9, DD-HOST-002).
 *
 * `omp --mode json -p PROMPT` is the one-shot print entry measured on
 * 2026-10-20. The kernel enforces the declared timeout; a single hook handler
 * in OMP is capped at 30 s, so the entry timeout stays below usual review
 * durations only because generation is a separate spawn.
 */

import { OMP_HOST_ID, OMP_HOST_VERSION } from "./manifest.js";

/**
 * Structural mirror of the kernel's `CliGenerationSpec`.
 *
 * Adapters may not import the kernel (DD-FND-021), so the declaration shape is
 * repeated here and checked structurally by the kernel factory.
 */
export interface GenerationSpecDeclaration {
  readonly schema_version: "rsi.cli_generation_spec/1";
  readonly backend_id: string;
  readonly host_id: string;
  readonly backend_version: string;
  readonly binary_name: string;
  readonly executable_env?: string;
  readonly argv_template: readonly string[];
  readonly prompt_transport: "stdin" | "argv" | "file";
  readonly output_protocol: "jsonl" | "json_result" | "text";
  readonly result_field?: string;
  /** Declarative text extraction from a `jsonl` host event stream. */
  readonly output_extract?: {
    readonly schema_version: "rsi.cli_output_extract/1";
    readonly select?: readonly {
      readonly path: string;
      readonly equals: string | number | boolean;
    }[];
    readonly text_paths: readonly string[];
    readonly combine?: "first" | "last" | "concat";
  };
  /** Declarative final-newline policy for the extracted candidate text. */
  readonly output_normalization?: {
    readonly schema_version: "rsi.cli_output_normalization/1";
    readonly final_newline?: "preserve" | "ensure";
  };
  readonly timeout_ms: number;
  readonly cancel_signal: "SIGTERM" | "SIGINT";
  readonly max_output_bytes: number;
  readonly availability: "available" | "blocked" | "unsupported";
  readonly verification: "native_verified" | "entry_observed" | "unverified" | "blocked";
  readonly blocker_code?: string;
  readonly protocol_versions: readonly string[];
  readonly network: "disabled" | "restricted" | "enabled";
  readonly glue_script?: string;
  readonly legacy_default_backend?: boolean;
}

const CREDENTIAL_ENV = Symbol.for("evoplug.cli_generation.credential_env_vars");

/**
 * OMP is the Pi-compatible CLI family, so the provider API-key names are the
 * ones Pi documents (`docs/providers.md`). Only names are declared.
 */
const PROVIDER_CREDENTIAL_ENV = Object.freeze([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "OPENCODE_API_KEY",
  "RADIUS_API_KEY",
  "TYPESAFE_API_KEY",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "BASETEN_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  "MOONSHOT_API_KEY"
]);

export const OMP_GENERATION_SPEC: GenerationSpecDeclaration = Object.freeze(
  Object.defineProperty({
  schema_version: "rsi.cli_generation_spec/1" as const,
  backend_id: "oh-my-pi.cli_spawn",
  host_id: OMP_HOST_ID,
  backend_version: OMP_HOST_VERSION,
  binary_name: "omp",
  argv_template: Object.freeze([
    "--mode",
    "json",
    "--no-tools",
    "--no-extensions",
    "--system-prompt",
    "You are a deterministic JSON Lines generator. Never call tools, never read files, and never emit tool-call markup. Reply only with the requested protocol lines.",
    "-p",
    "{{prompt}}"
  ]),
  prompt_transport: "argv" as const,
  output_protocol: "jsonl" as const,
  output_extract: Object.freeze({
    schema_version: "rsi.cli_output_extract/1" as const,
    select: Object.freeze([
      Object.freeze({ path: "type", equals: "message_end" }),
      Object.freeze({ path: "message.role", equals: "assistant" })
    ]),
    text_paths: Object.freeze(["message.content.*.text"]),
    combine: "last" as const
  }),
  output_normalization: Object.freeze({
    schema_version: "rsi.cli_output_normalization/1" as const,
    final_newline: "ensure" as const
  }),
  timeout_ms: 300_000,
  cancel_signal: "SIGTERM" as const,
  max_output_bytes: 32 * 1024 * 1024,
  availability: "available" as const,
  verification: "entry_observed" as const,
  protocol_versions: Object.freeze(["omp-print-json/1"]),
  network: "enabled" as const
  }, CREDENTIAL_ENV, {
    value: PROVIDER_CREDENTIAL_ENV,
    enumerable: false
  })
);
