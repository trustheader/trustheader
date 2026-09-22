#!/usr/bin/env node
/* global console */

import { readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_WINDOW_RUNS_PER_DOMAIN = 30;

// This is deliberately explicit. Tests cover the default active set and the
// opt-in extension so a newly registered check cannot silently bypass the
// operational detector.
const REGISTERED_CHECK_IDS = Object.freeze([
  "bimi-certificate",
  "bimi-record-logo",
  "dkim-observed-selector-records",
  "dkim-selector-catalogue",
  "dmarc-external-destination",
  "dmarc-organisational-domain",
  "dmarc-policy",
  "dnssec-algorithm",
  "dnssec-chain-broken",
  "dnssec-records",
  "hygiene-blocklist",
  "hygiene-bulk-sender",
  "mx-hygiene",
  "mx-null",
  "spf-address-space",
  "spf-lookup-count",
  "spf-policy-strength",
  "spf-record",
  "tls-dane",
  "tls-mta-sts",
  "tls-reporting",
]);

const OPTIONAL_CHECK_IDS = Object.freeze(["hygiene-blocklist"]);

/**
 * The default is the currently advertised deployment set. An optional check
 * is included only when the caller has independently established that the
 * deployment is configured to run it; this command never receives a key.
 */
export const EXPECTED_CHECK_IDS = Object.freeze(
  REGISTERED_CHECK_IDS.filter((checkId) => !OPTIONAL_CHECK_IDS.includes(checkId)),
);

const statuses = Object.freeze(["pass", "fail", "warn", "info", "skipped", "error"]);

const legitimateSkippedReasons = Object.freeze({
  "bimi-certificate": Object.freeze([
    "Certificate inspection cannot run without an evidence location.",
    "No certificate is applicable to an explicit no-logo declaration.",
  ]),
  "tls-dane": Object.freeze([
    /^MX DNS response is not assessable for DANE\./,
    /^No ordinary MX host is available for SMTP TLSA lookup\./,
    /^TLSA lookup for .+ was not assessable\./,
  ]),
  "mx-null": Object.freeze([
    "Report-volume evidence is required before parked-domain posture can be assessed.",
  ]),
});

export function buildAssessmentResultHealthSql(
  windowRunsPerDomain = DEFAULT_WINDOW_RUNS_PER_DOMAIN,
  checkIds = EXPECTED_CHECK_IDS,
) {
  if (!Number.isSafeInteger(windowRunsPerDomain) || windowRunsPerDomain < 1) {
    throw new Error("windowRunsPerDomain must be a positive integer");
  }
  const expectedChecks = validateExpectedCheckIds(checkIds)
    .map((checkId) => `('${checkId.replaceAll("'", "''")}')`)
    .join(",\n    ");
  return `WITH
  expected_check(check_id) AS (
    VALUES
    ${expectedChecks}
  ),
  ranked_run AS (
    SELECT
      run.tenant_id,
      run.id,
      run.domain,
      ROW_NUMBER() OVER (
        PARTITION BY run.tenant_id, run.domain
        ORDER BY run.started_at DESC, run.id DESC
      ) AS recency
    FROM assessment_run AS run
    INNER JOIN monitored_domain AS domain
      ON domain.tenant_id = run.tenant_id
     AND domain.domain = run.domain
     AND domain.is_active = 1
    WHERE run.finished_at IS NOT NULL
  ),
  recent_run AS (
    SELECT tenant_id, id, domain
    FROM ranked_run
    WHERE recency <= ${String(windowRunsPerDomain)}
  )
SELECT
  expected.check_id,
  finding.status,
  finding.detail,
  COUNT(*) AS observation_count
FROM expected_check AS expected
CROSS JOIN recent_run AS run
LEFT JOIN assessment_finding AS finding
  ON finding.tenant_id = run.tenant_id
 AND finding.assessment_run_id = run.id
 AND finding.check_id = expected.check_id
GROUP BY expected.check_id, finding.status, finding.detail
ORDER BY expected.check_id, finding.status, finding.detail;`;
}

export function analyzeAssessmentResultHealth(rows, checkIds = EXPECTED_CHECK_IDS) {
  if (!Array.isArray(rows)) throw new Error("query rows must be an array");
  const expectedCheckIds = validateExpectedCheckIds(checkIds);
  const byCheck = new Map(expectedCheckIds.map((checkId) => [checkId, []]));
  for (const row of rows) {
    if (!isRecord(row) || typeof row.check_id !== "string") {
      throw new Error("query row has no check_id");
    }
    if (!byCheck.has(row.check_id)) throw new Error(`unexpected check_id ${row.check_id}`);
    const count = Number(row.observation_count);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`invalid observation_count for ${row.check_id}`);
    }
    const status = row.status === null ? "absent" : row.status;
    if (status !== "absent" && !statuses.includes(status)) {
      throw new Error(`unexpected status ${String(status)} for ${row.check_id}`);
    }
    byCheck.get(row.check_id).push({
      status,
      detail: typeof row.detail === "string" ? row.detail : null,
      count,
    });
  }

  const checks = expectedCheckIds.map((checkId) => {
    const distribution = {
      pass: 0,
      fail: 0,
      warn: 0,
      info: 0,
      skipped: 0,
      error: 0,
      absent: 0,
    };
    const observations = byCheck.get(checkId);
    for (const observation of observations) {
      distribution[observation.status] += observation.count;
    }
    const total = Object.values(distribution).reduce((sum, count) => sum + count, 0);
    const legitimateSkipped = observations
      .filter(({ status }) => status === "skipped")
      .reduce(
        (sum, observation) =>
          sum + (isLegitimateSkipped(checkId, observation.detail) ? observation.count : 0),
        0,
      );
    const unproven = distribution.skipped + distribution.error + distribution.absent;
    let defect = null;
    const realResultCount =
      distribution.pass + distribution.fail + distribution.warn + distribution.info;
    if (total > 0 && distribution.absent === total) defect = "all-absent";
    else if (distribution.fail > 0 && realResultCount === distribution.fail) defect = "all-failed";
    else if (
      distribution.skipped > 0 &&
      realResultCount === 0 &&
      distribution.error === 0 &&
      legitimateSkipped !== distribution.skipped
    )
      defect = "all-skipped";
    else if (
      realResultCount === 0 &&
      (distribution.error > 0 || distribution.skipped > legitimateSkipped)
    )
      defect = "all-unproven";
    return Object.freeze({
      checkId,
      distribution: Object.freeze(distribution),
      total,
      unproven,
      defect,
    });
  });
  const totalObservations = checks[0]?.total ?? 0;
  if (checks.some(({ total }) => total !== totalObservations)) {
    throw new Error("query did not return the same trailing run population for every check");
  }
  return Object.freeze({
    totalObservations,
    checks: Object.freeze(checks),
    defects: Object.freeze(checks.filter(({ defect }) => defect !== null)),
  });
}

export function renderAssessmentResultHealth(analysis) {
  const lines = [
    `assessment-result-health observations=${String(analysis.totalObservations)} checks=${String(analysis.checks.length)} defects=${String(analysis.defects.length)}`,
  ];
  for (const check of analysis.checks) {
    const counts = Object.entries(check.distribution)
      .map(([status, count]) => `${status}=${String(count)}`)
      .join(" ");
    lines.push(
      `${check.checkId} ${counts} unproven=${String(check.unproven)} defect=${check.defect ?? "none"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function isLegitimateSkipped(checkId, detail) {
  if (detail === null) return false;
  return (legitimateSkippedReasons[checkId] ?? []).some((reason) =>
    typeof reason === "string" ? detail === reason : reason.test(detail),
  );
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapWranglerRows(value) {
  if (Array.isArray(value) && value.every((row) => isRecord(row) && "check_id" in row))
    return value;
  if (!Array.isArray(value) || value.length !== 1 || !isRecord(value[0])) {
    throw new Error("input is not a Wrangler D1 JSON result");
  }
  const results = value[0].results;
  if (!Array.isArray(results)) throw new Error("Wrangler D1 result has no results array");
  return results;
}

async function main(argumentsList) {
  const options = parseCommandArguments(argumentsList);
  if (options.mode === "print-sql") {
    process.stdout.write(
      `${buildAssessmentResultHealthSql(DEFAULT_WINDOW_RUNS_PER_DOMAIN, options.checkIds)}\n`,
    );
    return 0;
  }
  const value = JSON.parse(await readFile(options.input, "utf8"));
  const analysis = analyzeAssessmentResultHealth(unwrapWranglerRows(value), options.checkIds);
  process.stdout.write(renderAssessmentResultHealth(analysis));
  if (analysis.totalObservations === 0) return 2;
  return analysis.defects.length === 0 ? 0 : 1;
}

function parseCommandArguments(argumentsList) {
  const argumentsCopy = [...argumentsList];
  const includeChecks = [];
  while (argumentsCopy[0] === "--include-check") {
    argumentsCopy.shift();
    const checkId = argumentsCopy.shift();
    if (checkId === undefined) {
      throw new Error("--include-check requires a check ID");
    }
    if (!OPTIONAL_CHECK_IDS.includes(checkId)) {
      throw new Error(`--include-check is not allowed for ${checkId}`);
    }
    includeChecks.push(checkId);
  }
  const checkIds = Object.freeze(
    [...new Set([...EXPECTED_CHECK_IDS, ...includeChecks])].sort((left, right) =>
      left.localeCompare(right),
    ),
  );
  if (argumentsCopy.length === 1 && argumentsCopy[0] === "--print-sql") {
    return { mode: "print-sql", checkIds };
  }
  if (argumentsCopy.length === 2 && argumentsCopy[0] === "--input") {
    return { mode: "input", input: argumentsCopy[1], checkIds };
  }
  throw new Error(
    "usage: assessment-result-health.mjs [--include-check hygiene-blocklist] --print-sql | --input <wrangler-json>",
  );
}

function validateExpectedCheckIds(checkIds) {
  if (!Array.isArray(checkIds) || checkIds.length === 0) {
    throw new Error("expected check IDs must be a non-empty array");
  }
  const unique = new Set(checkIds);
  if (
    unique.size !== checkIds.length ||
    !checkIds.every(
      (checkId) => typeof checkId === "string" && REGISTERED_CHECK_IDS.includes(checkId),
    )
  ) {
    throw new Error("expected check IDs must be unique registered check IDs");
  }
  return Object.freeze([...checkIds]);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
