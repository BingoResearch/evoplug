const MANDATORY_GATE_IDS = Object.freeze([
  "documentation",
  "s",
  "h",
  "p",
  "consistency",
  "jev",
  "cost"
]);

const VERDICTS = new Set([
  "passed",
  "passed_sampled",
  "failed",
  "blocked",
  "unknown",
  "inconclusive",
  "not_run",
  "skipped",
  "not_evaluated"
]);
const PASS_STATUSES = new Set(["passed", "passed_sampled"]);
const SAMPLED_GATE_IDS = new Set(["p", "cost"]);
const SAMPLED_POLICY_MODE = "sampled_release";
export const RELEASE_EVALUATOR_VERSION = "release-gate/3";

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const EVIDENCE_REF_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/;
const MAX_EVIDENCE_REF_LENGTH = 512;
const MAX_CLAIM_SCOPE_LENGTH = 256;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value) {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function isClaimScope(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CLAIM_SCOPE_LENGTH &&
    value === value.trim() &&
    !/\s/.test(value);
}

function isEvidenceRef(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_EVIDENCE_REF_LENGTH &&
    value === value.trim() &&
    EVIDENCE_REF_PATTERN.test(value);
}

function uniqueReasons(reasons) {
  return [...new Set(reasons)];
}

function report(blockedReasons, gates, matrix) {
  const blocked_reasons = uniqueReasons(blockedReasons);
  return {
    schema_version: "evoplug.release_evaluation/1",
    evaluator_version: RELEASE_EVALUATOR_VERSION,
    release_verdict: blocked_reasons.length === 0 ? "passed" : "blocked",
    blocked_reasons,
    matrix,
    gates
  };
}

function invalidRequiredGate(row, index, id, reasons) {
  const label = id ?? `gate#${index}`;
  if (Object.hasOwn(row, "required") && typeof row.required !== "boolean") {
    reasons.push(`${label}:invalid_required`);
  }
  if (typeof row.status !== "string" || !VERDICTS.has(row.status)) {
    reasons.push(`${label}:unknown`);
  }
  if (row.evidence_refs !== undefined && !Array.isArray(row.evidence_refs)) {
    reasons.push(`${label}:evidence_invalid`);
  }
}

/**
 * Validate the binding declared by a passed mandatory gate.
 *
 * The current source snapshot and claim scope are evaluator inputs. The
 * evaluator never reads files: callers must hash the artifacts and declare
 * those hashes, and the evaluator only checks that the declarations are
 * structurally valid and match the explicit evaluation context.
 */
function validatePassedGate(row, id, currentSource, currentScope, reasons) {
  if (row.status === "passed_sampled") {
    if (!SAMPLED_GATE_IDS.has(id)) {
      reasons.push(`${id}:sampled_status_not_allowed`);
    }
    if (row.policy_mode !== SAMPLED_POLICY_MODE) {
      reasons.push(`${id}:sampled_policy_missing`);
    }
  } else if (Object.hasOwn(row, "policy_mode")) {
    reasons.push(`${id}:policy_mode_unexpected`);
  }
  if (currentSource !== null) {
    if (!Object.hasOwn(row, "source_snapshot_sha256")) {
      reasons.push(`${id}:source_snapshot_missing`);
    } else if (!isSha256(row.source_snapshot_sha256)) {
      reasons.push(`${id}:source_snapshot_invalid`);
    } else if (row.source_snapshot_sha256 !== currentSource) {
      reasons.push(`${id}:source_mismatch`);
    }
  }

  if (currentScope !== null) {
    if (!Object.hasOwn(row, "claim_scope")) {
      reasons.push(`${id}:claim_scope_missing`);
    } else if (!isClaimScope(row.claim_scope)) {
      reasons.push(`${id}:claim_scope_invalid`);
    } else if (row.claim_scope !== currentScope) {
      reasons.push(`${id}:scope_mismatch`);
    }
  }

  const refs = row.evidence_refs;
  if (!Array.isArray(refs) || refs.length === 0) {
    reasons.push(`${id}:evidence_missing`);
    return;
  }

  const seen = new Map();
  refs.forEach((entry, index) => {
    if (!isRecord(entry)) {
      reasons.push(`${id}:evidence_ref_invalid:${index}`);
      return;
    }
    const ref = entry.ref;
    const label = isEvidenceRef(ref) ? ref : `${index}`;
    if (!isEvidenceRef(ref)) {
      reasons.push(`${id}:evidence_ref_invalid:${label}`);
    }
    if (!isSha256(entry.sha256)) {
      reasons.push(`${id}:evidence_hash_invalid:${label}`);
    }
    if (!isEvidenceRef(ref)) return;
    if (seen.has(ref)) {
      reasons.push(seen.get(ref) === entry.sha256
        ? `${id}:evidence_duplicate_ref:${ref}`
        : `${id}:evidence_hash_mismatch:${ref}`);
      return;
    }
    seen.set(ref, entry.sha256);
  });
}

/**
 * Evaluate a release matrix without upgrading incomplete evidence.
 *
 * Contract:
 * - `gates` must contain each mandatory gate exactly once: documentation, s,
 *   h, p, consistency, jev, cost.
 * - Every mandatory gate is required and must explicitly report `passed`;
 *   only `p` and `cost` may instead report `passed_sampled` with
 *   `policy_mode: "sampled_release"`.
 * - A passed gate must carry `source_snapshot_sha256` and `claim_scope` that
 *   match the explicit evaluator input, plus at least one evidence ref.
 * - Evidence refs are `{ ref, sha256 }` objects. `ref` is a non-empty URI-like
 *   identifier and `sha256` is `sha256:<64 lowercase hex>`.
 * - The evaluator is pure. It compares caller-supplied hashes and does not
 *   verify files, blobs, or remote artifacts.
 */
export function evaluateRelease(input) {
  const matrix = {
    required_gate_ids: [...MANDATORY_GATE_IDS],
    supplied_gate_ids: [],
    complete: false,
    source_snapshot_sha256: null,
    claim_scope: null
  };
  const rows = isRecord(input) ? input.gates : undefined;
  if (!Array.isArray(rows) || rows.length === 0) {
    return report(["release_matrix_missing"], [], matrix);
  }

  const blockedReasons = [];
  const currentSource = isSha256(input?.source_snapshot_sha256) ? input.source_snapshot_sha256 : null;
  const currentScope = isClaimScope(input?.claim_scope) ? input.claim_scope : null;
  matrix.source_snapshot_sha256 = currentSource;
  matrix.claim_scope = currentScope;

  if (input?.evaluator_version !== undefined && input.evaluator_version !== RELEASE_EVALUATOR_VERSION) {
    blockedReasons.push("release_evaluator_version_mismatch");
  }
  if (input?.source_snapshot_sha256 === undefined || input?.source_snapshot_sha256 === null) {
    blockedReasons.push("source_snapshot_missing");
  } else if (currentSource === null) {
    blockedReasons.push("source_snapshot_invalid");
  }
  if (input?.claim_scope === undefined || input?.claim_scope === null) {
    blockedReasons.push("claim_scope_missing");
  } else if (currentScope === null) {
    blockedReasons.push("claim_scope_invalid");
  }

  const records = [];
  const gateCounts = new Map();
  const evidenceHashes = new Map();

  rows.forEach((row, index) => {
    if (!isRecord(row)) {
      blockedReasons.push(`gate:${index}:malformed`);
      records.push({
        index,
        id: null,
        required: true,
        status: "unknown",
        reason: null,
        evidence_refs: [],
        evidence_bindings: []
      });
      return;
    }

    const gateId = typeof row.id === "string" && row.id.length > 0 && row.id === row.id.trim()
      ? row.id
      : null;
    const required = row.required !== false;
    const status = typeof row.status === "string" && VERDICTS.has(row.status) ? row.status : "unknown";
    const reason = typeof row.reason === "string" ? row.reason : null;
    const policyMode = typeof row.policy_mode === "string" ? row.policy_mode : null;

    invalidRequiredGate(row, index, gateId, blockedReasons);
    if (gateId === null) {
      blockedReasons.push(`gate:${index}:malformed_id`);
    } else {
      gateCounts.set(gateId, (gateCounts.get(gateId) ?? 0) + 1);
    }

    const evidenceRefs = [];
    const evidenceBindings = [];
    if (Array.isArray(row.evidence_refs)) {
      for (const entry of row.evidence_refs) {
        if (typeof entry === "string") {
          evidenceRefs.push(entry);
        } else if (isRecord(entry)) {
          if (typeof entry.ref === "string") evidenceRefs.push(entry.ref);
          if (typeof entry.ref === "string" && typeof entry.sha256 === "string") {
            evidenceBindings.push({ ref: entry.ref, sha256: entry.sha256 });
            if (isEvidenceRef(entry.ref) && isSha256(entry.sha256)) {
              if (evidenceHashes.has(entry.ref) && evidenceHashes.get(entry.ref) !== entry.sha256) {
                blockedReasons.push(`evidence_hash_mismatch:${entry.ref}`);
              } else {
                evidenceHashes.set(entry.ref, entry.sha256);
              }
            }
          }
        }
      }
    }

    records.push({
      index,
      id: gateId,
      required,
      status,
      reason,
      policy_mode: policyMode,
      evidence_refs: evidenceRefs,
      evidence_bindings: evidenceBindings
    });

    if (gateId !== null && required && PASS_STATUSES.has(status) && MANDATORY_GATE_IDS.includes(gateId)) {
      validatePassedGate(row, gateId, currentSource, currentScope, blockedReasons);
    }
  });

  const supplied = [];
  for (const record of records) {
    if (record.id !== null) supplied.push(record.id);
  }
  matrix.supplied_gate_ids = supplied;
  matrix.complete = records.length === MANDATORY_GATE_IDS.length &&
    supplied.length === records.length &&
    MANDATORY_GATE_IDS.every((id) => gateCounts.get(id) === 1);

  for (const id of MANDATORY_GATE_IDS) {
    if (!gateCounts.has(id)) blockedReasons.push(`missing_gate:${id}`);
  }
  for (const [id, count] of gateCounts) {
    if (count > 1) blockedReasons.push(`duplicate_gate:${id}`);
    if (!MANDATORY_GATE_IDS.includes(id)) blockedReasons.push(`unknown_gate:${id}`);
  }
  for (const record of records) {
    const label = record.id ?? `gate#${record.index}`;
    if (!record.required) {
      blockedReasons.push(`${label}:not_required`);
    }
    if (record.required && !PASS_STATUSES.has(record.status)) {
      blockedReasons.push(`${label}:${record.status}`);
    }
  }

  const gates = records.map((record) => ({
    id: record.id ?? `gate#${record.index}`,
    required: record.required,
    status: record.status,
    evidence_refs: record.evidence_refs,
    ...(record.reason === null ? {} : { reason: record.reason }),
    ...(record.policy_mode === null ? {} : { policy_mode: record.policy_mode }),
    ...(record.evidence_bindings.length === 0 ? {} : { evidence_bindings: record.evidence_bindings })
  }));
  return report(blockedReasons, gates, matrix);
}

export function productReleaseGates(input) {
  const steps = Array.isArray(input?.steps) ? input.steps : [];
  const stepPassed = (names) => names.length > 0 && names.every((name) => {
    const step = steps.find((entry) => entry?.name === name);
    return step?.exit_code === 0;
  });
  const evidenceList = (value) => {
    const values = Array.isArray(value) ? value : [value];
    return values.filter((entry) => typeof entry === "string" && entry.length > 0);
  };
  const verdictOf = (value, fallback) => (VERDICTS.has(value) ? value : fallback);
  const hasHost = input?.host_execution === "attempted";
  const productPassed = input?.product_success === true;
  const sourceStable = input?.source_stable === true;
  const hostReport = input?.host_report_success === true;
  const jev = input?.jev_verdict ?? "blocked";
  const documentation = input?.documentation_verdict ?? "not_run";
  const p = input?.p_verdict ?? "not_run";
  const cost = input?.cost_verdict ?? "not_run";
  const pPolicy = input?.p_policy ?? null;
  const costPolicy = input?.cost_policy ?? null;
  return [
    {
      id: "documentation",
      status: verdictOf(documentation, "unknown"),
      reason: documentation === "passed" ? undefined : (input?.documentation_reason ?? "documentation_gate_not_supplied"),
      evidence_refs: evidenceList(input?.documentation_evidence)
    },
    {
      id: "s",
      status: productPassed && stepPassed(["check", "build", "s-core", "s-core-repeat-1", "s-core-repeat-2", "contract-s", "e2e", "load-performance", "load-stress"])
        ? "passed" : "failed",
      evidence_refs: steps.filter((step) => step?.report).map((step) => step.report)
    },
    {
      id: "h",
      status: hasHost && hostReport ? "passed" : hasHost ? "unknown" : "not_run",
      reason: hasHost ? (hostReport ? undefined : "host_report_not_verified") : "host_plan_not_run",
      evidence_refs: hasHost ? [input.host_report].filter(Boolean) : []
    },
    {
      id: "p",
      status: verdictOf(p, "unknown"),
      reason: PASS_STATUSES.has(p) ? undefined : (input?.p_reason ?? "preregistered_effect_evidence_not_supplied"),
      ...(p === "passed_sampled" ? { policy_mode: pPolicy } : {}),
      evidence_refs: evidenceList(input?.p_evidence)
    },
    {
      id: "consistency",
      status: sourceStable && productPassed ? "passed" : "failed",
      reason: sourceStable ? undefined : "source_snapshot_changed",
      evidence_refs: input?.source_manifest ? [input.source_manifest] : []
    },
    {
      id: "jev",
      status: VERDICTS.has(jev) ? jev : "unknown",
      reason: jev === "passed" ? undefined : (input?.jev_reason ?? "production_jev_route_not_verified"),
      evidence_refs: evidenceList(input?.jev_evidence)
    },
    {
      id: "cost",
      status: verdictOf(cost, "unknown"),
      reason: PASS_STATUSES.has(cost) ? undefined : (input?.cost_reason ?? "external_usage_cost_evidence_not_supplied"),
      ...(cost === "passed_sampled" ? { policy_mode: costPolicy } : {}),
      evidence_refs: evidenceList(input?.cost_evidence)
    }
  ];
}

export { MANDATORY_GATE_IDS };
