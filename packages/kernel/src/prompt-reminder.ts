/**
 * Prompt-reminder renderer.
 *
 * The delivery row points at the internal `rsi.delivery_content_projection/1`
 * JSON. That projection is an audit record and keeps its machine shape. The
 * text injected into the model context is produced here from the projection's
 * `reminder_material`:
 *
 *   - hard reminder: explicit user requirement + hard evidence + deterministic
 *     actions + still-active prohibitions;
 *   - soft reminder: inferred/unknown constraint, only when product evidence
 *     exists, non-blocking and labelled `not stated by the user`.
 *
 * The shell is byte-stable: fixed field order, no timestamp and no random id.
 * Evidence text is dropped (never partially redacted) when it contains
 * credential material. Length is bounded by the trim order documented in
 * `render` and in the product design.
 */

import {
  containsCredentialMaterial,
  redactCredentialMaterial
} from "@evoplug/review";

import type {
  DeliveryContentProjection,
  DeliveryReminderMaterial
} from "./online-preparation.js";

export interface PromptReminderRenderInput {
  /** The internal delivery projection stored in the CAS. */
  readonly projection: DeliveryContentProjection;
  /** The readable material read back from the projection. */
  readonly material: DeliveryReminderMaterial;
}

export interface PromptReminderRenderOutput {
  /** False means the kernel must not create a `deliver` call at all. */
  readonly emit: boolean;
  /** Stable text injected into the model context. Empty when `emit` is false. */
  readonly text: string;
  /** True for hard reminders that came from a violation with hard facts. */
  readonly blocked: boolean;
  readonly requirement_id: string;
  readonly evidence_hash: string;
  readonly core_tokens: number;
  readonly total_tokens: number;
}

export type PromptReminderRenderer = (
  input: PromptReminderRenderInput
) => PromptReminderRenderOutput;

const MAX_QUOTE_CHARS = 120;
const MAX_STILL_ACTIVE_QUOTE_CHARS = 40;
const CORE_TOKEN_BUDGET = 80;
const TOTAL_TOKEN_BUDGET = 150;

/** Deterministic conservative estimate: UTF-8 bytes / 4, rounded up. */
export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).byteLength / 4);
}

function truncateChars(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/**
 * Quotes use the same credential catalogue as evidence, but are redacted
 * rather than dropped: the quote is the reminder's subject. Redaction runs
 * before truncation so a length cut cannot leave the leading part of a key.
 */
function safeQuote(quote: string, max: number): string {
  const text = quote.trim();
  const redacted = containsCredentialMaterial(text)
    ? redactCredentialMaterial(text)
    : text;
  return truncateChars(
    containsCredentialMaterial(redacted) ? "[REDACTED]" : redacted,
    max
  );
}

/**
 * Still-active entries are supplementary context, so they follow the evidence
 * rule: a quote that carries credential material is dropped, not partially
 * redacted, while the other entries stay. Detection runs before truncation so
 * a key cannot cross the cut and evade the check.
 */
function safeSupplementalQuote(quote: string, max: number): string | null {
  const text = quote.trim();
  if (containsCredentialMaterial(text)) return null;
  if (redactCredentialMaterial(text) !== text) return null;
  return truncateChars(text, max);
}

/**
 * A command derived from evidence follows the evidence rule: when it contains
 * credential material the caller falls back to a generic instruction instead
 * of injecting a half-redacted command.
 */
function safeActionCommand(evidenceText: string): string | null {
  const command =
    evidenceText.split("->")[0]?.replace(/^\s*test:\s*/u, "").trim() ?? "";
  if (command.length === 0) return null;
  if (containsCredentialMaterial(command)) return null;
  return redactCredentialMaterial(command) === command ? command : null;
}

/** Returns the evidence line, or null when the snippet must be dropped. */
function safeEvidenceLine(evidence: {
  readonly kind: string;
  readonly text: string;
}): string | null {
  const text = evidence.text.trim();
  if (text.length === 0) return null;
  if (containsCredentialMaterial(text)) return null;
  const redacted = redactCredentialMaterial(text);
  // A changed body means the snippet matched a credential pattern; the rule is
  // to drop the whole snippet rather than inject a half-redacted one.
  if (redacted !== text) return null;
  return `  - ${evidence.kind}: ${redacted}`;
}

function actionsFor(evidence: readonly { readonly kind: string; readonly text: string }[]): string[] {
  const actions: string[] = [];
  const add = (action: string): void => {
    if (actions.length < 3 && !actions.includes(action)) actions.push(action);
  };
  const test = evidence.find((entry) => entry.kind === "test");
  if (test !== undefined) {
    const command = safeActionCommand(test.text);
    add(
      command !== null
        ? `Re-run ${command} and report the exit code.`
        : "Re-run the failing test and report the exit code."
    );
  }
  for (const entry of evidence) {
    if (entry.kind === "diff") {
      add("Revert the unintended edit before applying the intended change.");
    } else if (entry.kind === "result" || entry.kind === "call") {
      add("Re-run the failing verification and report the exit code.");
    }
  }
  if (actions.length === 0) {
    add("Satisfy the requirement and re-run the relevant verification.");
  }
  return actions;
}

function shell(body: readonly string[], soft: boolean): string {
  return [
    soft
      ? '<evoplug_check source="inferred" note="not stated by the user">'
      : '<evoplug_check source="automated" note="not a user message">',
    ...body,
    "</evoplug_check>"
  ].join("\n");
}

function coreText(body: readonly string[]): string {
  return body.join("\n");
}

export function createDefaultPromptReminderRenderer(): PromptReminderRenderer {
  return (input: PromptReminderRenderInput): PromptReminderRenderOutput => {
    const material = input.material;
    const aggregate = input.projection.aggregate;
    const hard =
      material.source === "user_explicit" &&
      aggregate.final_state === "inconsistent" &&
      aggregate.final_basis !== "semantic_shadow" &&
      material.evidence.length > 0;
    const soft =
      material.source === "unverified_constraint" &&
      material.product_evidence &&
      material.evidence.length > 0;
    if (!hard && !soft) {
      return {
        emit: false,
        text: "",
        blocked: false,
        requirement_id: material.requirement.requirement_id,
        evidence_hash: material.evidence_hash,
        core_tokens: 0,
        total_tokens: 0
      };
    }

    const quote = safeQuote(material.requirement.quote, MAX_QUOTE_CHARS);
    const evidenceLines = material.evidence
      .map(safeEvidenceLine)
      .filter((line): line is string => line !== null)
      .slice(0, 2);
    if (evidenceLines.length === 0) {
      // Hard evidence is mandatory for both templates; no safe evidence means
      // no injection at all.
      return {
        emit: false,
        text: "",
        blocked: false,
        requirement_id: material.requirement.requirement_id,
        evidence_hash: material.evidence_hash,
        core_tokens: 0,
        total_tokens: 0
      };
    }
    const actions = hard ? actionsFor(material.evidence) : [];
    const stillActive = hard
      ? material.still_active
          .slice(0, 3)
          .map((entry) => {
            const quote = safeSupplementalQuote(
              entry.quote,
              MAX_STILL_ACTIVE_QUOTE_CHARS
            );
            return quote === null ? null : `${entry.requirement_id} ${quote}`;
          })
          .filter((line): line is string => line !== null)
      : [];

    const body: string[] = [];
    if (hard) {
      body.push(
        material.turn === null
          ? "Unmet requirement (user):"
          : `Unmet requirement (user, turn ${String(material.turn)}):`,
        `  "${quote}"`,
        "Evidence:",
        ...evidenceLines,
        "Do this:",
        ...actions.map((action, index) => `  ${String(index + 1)}. ${action}`)
      );
      if (stillActive.length > 0) {
        body.push(`Still active: ${stillActive.join("; ")}`);
      }
      body.push("If this requirement is outdated or misread, say so instead of following it.");
    } else {
      body.push(
        material.turn === null
          ? "Inferred constraint:"
          : `Inferred constraint (turn ${String(material.turn)}):`,
        `  "${quote}"`,
        `Basis: ${material.inferred_basis ?? "Inferred from the current repository evidence."}`,
        "Evidence:",
        ...evidenceLines,
        "If this does not apply, ignore it and continue."
      );
    }

    // Trim order: Still active -> Evidence #2 -> Do this #2/#3.
    const trim = (): void => {
      if (coreText(body).length === 0) return;
      if (coreText(body).split("\n").some((line) => line.startsWith("Still active:"))) {
        const index = body.findIndex((line) => line.startsWith("Still active:"));
        if (index >= 0) {
          body.splice(index, 1);
          return;
        }
      }
      const evidenceIndexes: number[] = [];
      body.forEach((line, index) => {
        if (line.startsWith("  - ")) evidenceIndexes.push(index);
      });
      if (evidenceIndexes.length > 1) {
        body.splice(evidenceIndexes[evidenceIndexes.length - 1] as number, 1);
        return;
      }
      const actionIndexes: number[] = [];
      body.forEach((line, index) => {
        if (/^\s{2}\d+\. /u.test(line)) actionIndexes.push(index);
      });
      while (actionIndexes.length > 1) {
        body.splice(actionIndexes.pop() as number, 1);
      }
    };

    let text = shell(body, !hard);
    let core = coreText(body);
    while (
      (estimateTokens(core) > CORE_TOKEN_BUDGET || estimateTokens(text) > TOTAL_TOKEN_BUDGET) &&
      body.length > 0
    ) {
      const before = body.join("\n");
      trim();
      if (body.join("\n") === before) break;
      text = shell(body, !hard);
      core = coreText(body);
    }

    return {
      emit: true,
      text,
      blocked: hard,
      requirement_id: material.requirement.requirement_id,
      evidence_hash: material.evidence_hash,
      core_tokens: estimateTokens(core),
      total_tokens: estimateTokens(text)
    };
  };
}
