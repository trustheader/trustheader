#!/usr/bin/env node
/* global console */

import { readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_WINDOW_RUNS_PER_DOMAIN = 30;

// This is deliberately explicit. The registry parity test makes adding a check
// without adding it to the operational detector fail the ordinary test gate.
export const EXPECTED_CHECK_IDS = Object.freeze([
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
) {
  if (!Number.isSafeInteger(windowRunsPerDomain) || windowRunsPerDomain < 1) {
    throw new Error("windowRunsPerDomain must be a positive integer");
  }
  const expectedChecks = EXPECTED_CHECK_IDS.map(
    (checkId) => `('${checkId.replaceAll("'", "''")}')`,
  ).join(",\n    ");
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

export function analyzeAssessmentResultHealth(rows) {
  if (!Array.isArray(rows)) throw new Error("query rows must be an array");
  const byCheck = new Map(EXPECTED_CHECK_IDS.map((checkId) => [checkId, []]));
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

  const checks = EXPECTED_CHECK_IDS.map((checkId) => {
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
  if (argumentsList.length === 1 && argumentsList[0] === "--print-sql") {
    process.stdout.write(`${buildAssessmentResultHealthSql()}\n`);
    return 0;
  }
  if (argumentsList.length !== 2 || argumentsList[0] !== "--input") {
    throw new Error("usage: assessment-result-health.mjs --print-sql | --input <wrangler-json>");
  }
  const value = JSON.parse(await readFile(argumentsList[1], "utf8"));
  const analysis = analyzeAssessmentResultHealth(unwrapWranglerRows(value));
  process.stdout.write(renderAssessmentResultHealth(analysis));
  if (analysis.totalObservations === 0) return 2;
  return analysis.defects.length === 0 ? 0 : 1;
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
