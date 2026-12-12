/**
 * Write-side staleness planning for `state_fact` (DD-FND-074, design §3.2).
 *
 * The read projection already keeps `stale`/`stale_reason` and the outcome
 * downgrade turns a stale supporting fact into `version_stale`. This module
 * decides *which* facts a concrete artifact-change trigger invalidates:
 *
 *   - an artifact write (file modified again) compares the fact's bound
 *     `artifact_version` with the version the write produced;
 *   - a branch switch compares every explicitly bound fact with the version
 *     observed on the destination branch;
 *   - a test run compares the version the test executed against with the
 *     version now in force.
 *
 * Only facts that are `observed` or `verified`, not already stale, and bound
 * to a concrete `artifact_version` can transition. Unknown versions and
 * unobserved subjects never spread invalidation to unrelated facts: they are
 * reported as coverage gaps instead, matching the design rule that an unknown
 * dependency marks a capture gap rather than declaring every artifact dead.
 *
 * The planner is pure; `FactService.applyArtifactChange` commits the returned
 * after-images through the journal-backed state-row port.
 */

import { compareUtf8 } from "@evoplug/core";
import type { Id } from "@evoplug/core";
import type {
  ArtifactChangeCause,
  ArtifactVersionObservation,
  StaleCoverageGapReason,
} from "../domain/facts.js";
import type { StateFactStateRow } from "../rows.js";

export interface StaleFactPlanningInput {
  readonly trigger_event_id: Id<"ev">;
  readonly cause: ArtifactChangeCause;
  readonly observed: readonly ArtifactVersionObservation[];
  readonly facts: readonly StateFactStateRow[];
}

/** A candidate fact the trigger cannot decide; no transition is produced. */
export interface StaleCoverageGap {
  readonly fact_id: Id<"fact">;
  readonly subject: string;
  readonly reason: StaleCoverageGapReason;
  readonly cause: ArtifactChangeCause;
  readonly trigger_event_id: Id<"ev">;
}

/** One committed-intent stale transition with its complete after-image. */
export interface StaleFactTransition {
  readonly fact_id: Id<"fact">;
  readonly subject: string;
  readonly bound_artifact_version: string;
  readonly current_artifact_version: string;
  readonly stale_reason: "artifact_changed";
  readonly cause: ArtifactChangeCause;
  readonly trigger_event_id: Id<"ev">;
  readonly row_version_before: number;
  readonly row_version_after: number;
  readonly row: StateFactStateRow;
}

export interface StaleFactPlan {
  readonly trigger_event_id: Id<"ev">;
  readonly cause: ArtifactChangeCause;
  readonly transitions: readonly StaleFactTransition[];
  readonly coverage_gaps: readonly StaleCoverageGap[];
  readonly unchanged_fact_ids: readonly Id<"fact">[];
}

/** Result of persisting a stale plan through the state-row port. */
export interface ArtifactChangeCommitResult {
  readonly transitions: readonly StaleFactTransition[];
  readonly coverage_gaps: readonly StaleCoverageGap[];
  readonly unchanged_fact_ids: readonly Id<"fact">[];
  /** Number of journal-backed state-row batches committed. */
  readonly committed_batches: number;
}

/**
 * Collects the versions one trigger proves. A duplicate subject with two
 * different versions is treated as unknown (`null`) so the planner fails
 * closed into a coverage gap instead of picking one.
 */
function versionsBySubject(
  observed: readonly ArtifactVersionObservation[],
): Map<string, string | null> {
  const versions = new Map<string, string | null>();
  for (const entry of observed) {
    if (!versions.has(entry.subject)) {
      versions.set(entry.subject, entry.artifact_version);
      continue;
    }
    if (versions.get(entry.subject) !== entry.artifact_version) {
      versions.set(entry.subject, null);
    }
  }
  return versions;
}

function sortGaps(gaps: readonly StaleCoverageGap[]): StaleCoverageGap[] {
  return [...gaps].sort((left, right) => {
    const byFact = compareUtf8(left.fact_id, right.fact_id);
    if (byFact !== 0) return byFact;
    const byReason = compareUtf8(left.reason, right.reason);
    if (byReason !== 0) return byReason;
    return compareUtf8(left.subject, right.subject);
  });
}

/**
 * Decides the stale transitions and coverage gaps for one trigger.
 *
 * A branch switch treats every explicitly bound candidate as in scope: a
 * subject the trigger did not observe yields `dependency_unknown`. Writes and
 * test runs only touch the subjects they name, so an unobserved subject there
 * leaves the fact untouched rather than producing noise.
 */
export function planFactStaleness(input: StaleFactPlanningInput): StaleFactPlan {
  const versions = versionsBySubject(input.observed);
  const transitions: StaleFactTransition[] = [];
  const gaps: StaleCoverageGap[] = [];
  const unchanged: Id<"fact">[] = [];

  for (const fact of input.facts) {
    // `decideFact` returns true when the fact stays unchanged.
    const unchangedFact = decideFact(fact, input, versions, transitions, gaps);
    if (unchangedFact) unchanged.push(fact.fact_id);
  }

  transitions.sort((left, right) => compareUtf8(left.fact_id, right.fact_id));
  return {
    trigger_event_id: input.trigger_event_id,
    cause: input.cause,
    transitions,
    coverage_gaps: sortGaps(gaps),
    unchanged_fact_ids: unchanged.sort(compareUtf8),
  };
}

function decideFact(
  fact: StateFactStateRow,
  input: StaleFactPlanningInput,
  versions: ReadonlyMap<string, string | null>,
  transitions: StaleFactTransition[],
  gaps: StaleCoverageGap[],
): boolean {
  // A stale fact is already invalidated: replaying the same trigger is a
  // no-op, which is what makes the write side idempotent.
  if (fact.stale === 1) return true;
  // Only current evidence is invalidated. `claim`/`contradicted`/`unknown`
  // never backed a success decision, so a version change leaves them alone.
  if (fact.truth_state !== "observed" && fact.truth_state !== "verified") {
    return true;
  }

  const inScope = versions.has(fact.subject);
  if (!inScope) {
    // A branch switch cannot see the other branch's version of this subject;
    // record the gap instead of assuming the artifact is safe or dead.
    if (input.cause === "branch_switch") {
      gaps.push(gap(fact, input, "dependency_unknown"));
    }
    // Writes and test runs are scoped to the subjects they name: an unrelated
    // artifact is not affected and produces no gap noise.
    return true;
  }

  const current = versions.get(fact.subject);
  if (current === null || current === undefined) {
    gaps.push(gap(fact, input, "artifact_version_unknown"));
    return true;
  }
  if (fact.artifact_version === null) {
    gaps.push(gap(fact, input, "artifact_version_unknown"));
    return true;
  }
  // Writing identical bytes does not change the version: nothing to invalidate.
  if (current === fact.artifact_version) return true;

  transitions.push({
    fact_id: fact.fact_id,
    subject: fact.subject,
    bound_artifact_version: fact.artifact_version,
    current_artifact_version: current,
    stale_reason: "artifact_changed",
    cause: input.cause,
    trigger_event_id: input.trigger_event_id,
    row_version_before: fact.row_version,
    row_version_after: fact.row_version + 1,
    row: {
      ...fact,
      stale: 1,
      stale_reason: "artifact_changed",
      stale_trigger_event_id: input.trigger_event_id,
      row_version: fact.row_version + 1,
    },
  });
  return false;
}

function gap(
  fact: StateFactStateRow,
  input: StaleFactPlanningInput,
  reason: StaleCoverageGapReason,
): StaleCoverageGap {
  return {
    fact_id: fact.fact_id,
    subject: fact.subject,
    reason,
    cause: input.cause,
    trigger_event_id: input.trigger_event_id,
  };
}
