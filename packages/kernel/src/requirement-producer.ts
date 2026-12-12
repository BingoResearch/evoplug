/**
 * EC-9 — requirement clarification / confirmation producer.
 *
 * The W6 intake already turns a correction into a new `add` requirement. That
 * loses the difference between three kinds of follow-up the user can send in
 * the same task:
 *
 *   - a new statement that does not refer to anything already recorded → add;
 *   - a statement that narrows or explains an existing requirement
 *     ("澄清一下…") → clarify the same `requirement_id`;
 *   - a restatement of an existing requirement ("重申…") → confirm, which
 *     never creates a second requirement or moves the goal version.
 *
 * The producer is deterministic and cue-based. It never guesses an intent from
 * the model classifier: the classifier decides the feedback *kind* (correction
 * or new_goal), while this module decides the requirement *op*. Only a
 * `correction`/`new_goal` input reaches it.
 *
 * Origin rules are inherited from the ledger:
 *   - `human` + explicit + attested can apply, but extractor inference is
 *     always `proposed`; only a later explicit human acceptance confirms it;
 *   - `user` (typed host field) is `proposed` at most;
 *   - `unknown` may not create a requirement at all. A limit-shaped sentence
 *     from that origin becomes an `unverified_constraint` with authorization 0,
 *     usable only for conflict detection.
 *
 * Every write is idempotent: a replay of the same source event finds the op or
 * constraint row it already produced and does not append a second one.
 */

import { hashUtf8 } from "@evoplug/core";
import type { ErrorEnvelope, Id, Result, SourceRef, SourceRefPort } from "@evoplug/core";
import {
  RequirementService,
  isSafeRelativePath,
  type LedgerPorts,
  type LedgerSourceEvent,
  type RequirementOpDraft,
  type RequirementScope,
  type UnverifiedConstraintDraft
} from "@evoplug/ledger";

/* ------------------------------------------------------------------ */
/* Pure extraction                                                     */
/* ------------------------------------------------------------------ */

export type RequirementDeltaKind = "add" | "clarify" | "confirm";

export interface ExistingRequirement {
  readonly requirement_id: Id<"req">;
  readonly revision: number;
  readonly status: "proposed" | "active";
  readonly statement_text: string;
  readonly recorded_at: number;
}

export interface RequirementDelta {
  readonly op: RequirementDeltaKind;
  readonly target_requirement_id: Id<"req"> | null;
  readonly statement_text: string;
  readonly scope: RequirementScope;
}

export const EMPTY_REQUIREMENT_SCOPE: RequirementScope = {
  paths: [],
  hosts: [],
  modes: [],
  project_ids: []
};

/**
 * Forward-looking clarification cues. "我一直是这个意思" is deliberately not
 * one of them: a retrospective claim must stay an `add` effective from the
 * current event, never a rewrite of a historical requirement (W6 regression).
 */
const CLARIFY_CUES =
  /(澄清|更正一下|准确地说|准确说|说得更准确|我是说|我的意思是|我指的是|指的是|具体来说|换句话说|to clarify|i mean|more precisely|specifically)/iu;

/** A restatement of a requirement is a confirm, not a new version. */
const CONFIRM_CUES =
  /(重申|再强调|请记住|记住这一点|记住|就是之前说的|还是那个要求|as i said|to restate|restating|keep in mind)/iu;

/** A limit-shaped sentence. Only meaningful for unknown-origin input. */
const CONSTRAINT_CUES =
  /(不能|不要|不得|不允许|只能|必须|仅限|禁止|must not|cannot|can't|should not|never|only|must)/iu;

const TOKEN_PATTERN = /[A-Za-z][A-Za-z0-9_./-]{2,}/gu;
const HAN_PATTERN = /\p{Script=Han}+/gu;

/**
 * Han text has no spaces, so adjacent-character pairs are the stable match
 * key. Only discourse/pronoun bigrams are dropped; content-bearing pairs such
 * as `删除` or `安装` stay. Without this, a Chinese-only requirement yields an
 * empty token set and every clarification or restatement falls through to
 * `add`.
 */
const HAN_STOP_BIGRAMS = new Set([
  "我们",
  "你们",
  "他们",
  "她们",
  "这个",
  "那个",
  "这些",
  "那些",
  "就是",
  "说的",
  "一下",
  "的话",
  "如果",
  "因为",
  "所以",
  "但是",
  "然后"
]);

const STOP_TOKENS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "only",
  "not",
  "add",
  "new",
  "existing",
  "modify",
  "change",
  "keep",
  "use",
  "please",
  "should",
  "must",
  "can",
  "will",
  "have",
  "been",
  "are",
  "was",
  "were",
  "you",
  "all",
  "but",
  "before",
  "after",
  "when",
  "then",
  "than"
]);

/**
 * Normalizes a space/path token to its match key. Path components are split,
 * so "migrations/sql" and "migration" share the key `migration`.
 */
function normalizeToken(token: string): string | null {
  const parts = token
    .toLowerCase()
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => (part.length > 3 && part.endsWith("s") ? part.slice(0, -1) : part));
  const kept = parts.filter((part) => part.length >= 3 && !STOP_TOKENS.has(part));
  return kept.length === 0 ? null : kept.join(" ");
}

/** Stable match keys for one piece of text. */
export function requirementTokens(text: string): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const token = normalizeToken(match[0]);
    if (token === null) continue;
    for (const part of token.split(" ")) tokens.add(part);
  }
  for (const match of text.matchAll(HAN_PATTERN)) {
    const chars = [...match[0]];
    for (let index = 0; index + 1 < chars.length; index += 1) {
      const bigram = `${chars[index] ?? ""}${chars[index + 1] ?? ""}`;
      if (!HAN_STOP_BIGRAMS.has(bigram)) tokens.add(bigram);
    }
  }
  return tokens;
}

const SCOPE_ROOT =
  /\b(frontend|backend|migrations(?:\/sql)?|src|docs|tests?|api|public|assets|packages?|apps?)(?:\/[\w.-]+)*/giu;

/**
 * A conservative scope hint: a recognized workspace root becomes a `root/**`
 * glob. Anything else is `null`, which means "unrestricted" for conflict
 * detection, never "matches everything by accident".
 */
export function scopeHintFromText(text: string): RequirementScope | null {
  const paths = new Set<string>();
  for (const match of text.matchAll(SCOPE_ROOT)) {
    const raw = match[0].replace(/\/+$/u, "");
    const glob = raw.endsWith("/**") ? raw : `${raw}/**`;
    if (isSafeRelativePath(glob)) paths.add(glob);
  }
  if (paths.size === 0) return null;
  return {
    paths: [...paths].sort(),
    hosts: [],
    modes: [],
    project_ids: []
  };
}

/**
 * Chooses the most recent existing requirement that shares at least one match
 * key with the new text. Ties keep the newest revision.
 */
export function matchExistingRequirement(
  text: string,
  existing: readonly ExistingRequirement[]
): ExistingRequirement | null {
  const tokens = requirementTokens(text);
  if (tokens.size === 0) return null;
  const matches = existing
    .filter((requirement) => {
      const known = requirementTokens(requirement.statement_text);
      for (const token of tokens) {
        if (known.has(token)) return true;
      }
      return false;
    })
    .sort((left, right) => {
      if (left.recorded_at !== right.recorded_at) return right.recorded_at - left.recorded_at;
      return right.revision - left.revision;
    });
  return matches[0] ?? null;
}

/**
 * Decides one requirement delta for one input. At most one op is produced per
 * event so a single message cannot silently become several requirements.
 */
export function extractRequirementDelta(input: {
  readonly content: string;
  readonly existing: readonly ExistingRequirement[];
}): RequirementDelta | null {
  const content = input.content.trim();
  if (content.length === 0) return null;

  const match = matchExistingRequirement(content, input.existing);
  if (match !== null && CLARIFY_CUES.test(content)) {
    return {
      op: "clarify",
      target_requirement_id: match.requirement_id,
      statement_text: content,
      scope: scopeHintFromText(content) ?? EMPTY_REQUIREMENT_SCOPE
    };
  }
  if (match !== null && CONFIRM_CUES.test(content)) {
    // A restatement carries no payload; the ledger keeps the target's frozen
    // scope and acceptance criteria.
    return {
      op: "confirm",
      target_requirement_id: match.requirement_id,
      statement_text: "",
      scope: EMPTY_REQUIREMENT_SCOPE
    };
  }
  return {
    op: "add",
    target_requirement_id: null,
    statement_text: content,
    scope: scopeHintFromText(content) ?? EMPTY_REQUIREMENT_SCOPE
  };
}

/** The quote a constraint row must keep for an unknown-origin limit. */
export function extractUnverifiedConstraint(input: {
  readonly content: string;
}): { readonly quote: string; readonly scope_hint: RequirementScope | null } | null {
  const quote = input.content.trim();
  if (quote.length === 0) return null;
  if (!CONSTRAINT_CUES.test(quote)) return null;
  return { quote, scope_hint: scopeHintFromText(quote) };
}

/* ------------------------------------------------------------------ */
/* Producer                                                            */
/* ------------------------------------------------------------------ */

export interface RequirementProducerDeps {
  readonly ledger: LedgerPorts;
  readonly requirements: RequirementService;
  readonly sources: Pick<SourceRefPort, "resolve">;
}

export interface RequirementDeltaResult {
  readonly op_id: Id<"reqop"> | null;
  readonly requirement_id: Id<"req"> | null;
  readonly op: RequirementDeltaKind;
}

export interface RequirementProducer {
  /**
   * Records one add/clarify/confirm op for a committed human/typed-user input.
   * The caller has already decided the input is requirement-bearing.
   */
  recordDelta(input: {
    readonly source: LedgerSourceEvent;
    readonly content: string;
    readonly quote_ref: SourceRef;
  }): Promise<Result<RequirementDeltaResult | null, ErrorEnvelope>>;
  /**
   * Records an `unverified_constraint` for an unknown-origin limit. It writes
   * no requirement op and grants no authority. Returns false when the sentence
   * is not limit-shaped.
   */
  recordUnknownConstraint(input: {
    readonly source: LedgerSourceEvent;
    readonly content: string;
    readonly content_ref: SourceRef;
  }): Promise<Result<boolean, ErrorEnvelope>>;
}

function bindingFor(source: LedgerSourceEvent) {
  return {
    task_id: source.task_id,
    branch_id: source.branch_id,
    input_epoch: source.input_epoch ?? 1,
    goal_version: source.goal_version,
    config_version: source.config_version,
    watermark: source.watermark
  };
}

async function decodeStatement(
  sources: Pick<SourceRefPort, "resolve">,
  ref: SourceRef
): Promise<string> {
  const resolved = await sources.resolve(ref);
  if (!resolved.ok || !resolved.value.retrievable || resolved.value.bytes === null) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(resolved.value.bytes);
  } catch {
    return "";
  }
}

async function loadExistingRequirements(
  deps: RequirementProducerDeps,
  source: LedgerSourceEvent
): Promise<readonly ExistingRequirement[]> {
  const query = {
    task_id: source.task_id,
    branch_id: source.branch_id,
    watermark: source.watermark
  };
  const [rows, heads] = await Promise.all([
    deps.ledger.projection.listRequirementRows(query),
    deps.ledger.projection.listRequirementHeads(query)
  ]);
  if (!rows.ok || !heads.ok) return [];

  const current = new Map<string, { status: "proposed" | "active"; revision: number }>();
  for (const head of heads.value) {
    if (head.status !== "proposed" && head.status !== "active") continue;
    current.set(head.requirement_id, { status: head.status, revision: head.revision });
  }

  const existing: ExistingRequirement[] = [];
  for (const row of rows.value) {
    const head = current.get(row.requirement_id);
    if (head === undefined || head.revision !== row.revision) continue;
    existing.push({
      requirement_id: row.requirement_id,
      revision: row.revision,
      status: head.status,
      statement_text: await decodeStatement(deps.sources, row.statement_ref),
      recorded_at: row.recorded_at
    });
  }
  return existing;
}

function deltaDraft(
  source: LedgerSourceEvent,
  delta: RequirementDelta,
  statementTextHash: ReturnType<typeof hashUtf8>,
  quoteRef: SourceRef
): RequirementOpDraft {
  return {
    schema_version: "rsi.requirement_op/1",
    task_id: source.task_id,
    branch_id: source.branch_id,
    source_event_id: source.event_id,
    actor_origin: source.origin,
    directive_strength: source.directive_strength ?? "ambiguous",
    op: delta.op,
    target_requirement_id: delta.target_requirement_id,
    superseded_requirement_ids: [],
    statement_text: delta.statement_text,
    scope: delta.scope,
    acceptance: [],
    source_quote_ref: quoteRef,
    source_text_hash: statementTextHash
  };
}

export function createRequirementProducer(deps: RequirementProducerDeps): RequirementProducer {
  async function existingDeltaOp(
    source: LedgerSourceEvent
  ): Promise<{ readonly op_id: Id<"reqop">; readonly requirement_id: Id<"req"> | null; readonly op: RequirementDeltaKind } | null> {
    const ops = await deps.ledger.projection.listRequirementOpRows({
      task_id: source.task_id,
      branch_id: source.branch_id,
      watermark: source.watermark
    });
    if (!ops.ok) return null;
    const match = [...ops.value]
      .reverse()
      .find((op) => op.source_event_id === source.event_id);
    if (match === undefined) return null;
    if (match.op !== "add" && match.op !== "clarify" && match.op !== "confirm") return null;
    return {
      op_id: match.op_id,
      requirement_id: match.created_requirement_id ?? match.target_requirement_id,
      op: match.op
    };
  }

  async function existingConstraint(source: LedgerSourceEvent): Promise<boolean> {
    const rows = await deps.ledger.projection.listConstraintRows({
      task_id: source.task_id,
      branch_id: source.branch_id,
      watermark: source.watermark
    });
    if (!rows.ok) return false;
    return rows.value.some((row) => row.source_event_id === source.event_id);
  }

  return {
    async recordDelta(input) {
      const existing = await existingDeltaOp(input.source);
      if (existing !== null) {
        return {
          ok: true,
          status: "ok",
          value: {
            op_id: existing.op_id,
            requirement_id: existing.requirement_id,
            op: existing.op
          }
        };
      }

      const known = await loadExistingRequirements(deps, input.source);
      const delta = extractRequirementDelta({ content: input.content, existing: known });
      if (delta === null) return { ok: true, status: "ok", value: null };

      const draft = deltaDraft(input.source, delta, hashUtf8(delta.statement_text), input.quote_ref);
      const result = await deps.requirements.recordRequirementOps({
        binding: bindingFor(input.source),
        source_event_id: input.source.event_id,
        // Extractor inference is always `proposed`; only an explicit human
        // acceptance may apply it later.
        results: [{ draft, extractor_status: "proposed", conflict_requirement_ids: [] }],
        constraints: []
      });
      if (!result.ok) return result;
      return {
        ok: true,
        status: "ok",
        value: {
          op_id: result.value.op_ids[0] ?? null,
          requirement_id:
            result.value.requirement_ids[0] ?? delta.target_requirement_id ?? null,
          op: delta.op
        }
      };
    },

    async recordUnknownConstraint(input) {
      if (await existingConstraint(input.source)) {
        return { ok: true, status: "ok", value: true };
      }
      const extracted = extractUnverifiedConstraint({ content: input.content });
      if (extracted === null) return { ok: true, status: "ok", value: false };

      const constraint: UnverifiedConstraintDraft = {
        quote: extracted.quote,
        quote_hash: hashUtf8(extracted.quote),
        source_ref: input.content_ref,
        scope_hint: extracted.scope_hint,
        usable_for: ["context", "review", "trial"],
        conflict_with_requirement_ids: []
      };
      const result = await deps.requirements.recordRequirementOps({
        binding: bindingFor(input.source),
        source_event_id: input.source.event_id,
        results: [],
        constraints: [constraint]
      });
      if (!result.ok) return result;
      return { ok: true, status: "ok", value: true };
    }
  };
}
