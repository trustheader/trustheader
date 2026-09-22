#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  validateFixtureDomain,
  validateReportId,
  validateSourceIp,
} from "./render-wave31-population.mjs";

const OPERATOR_INCLUDED = "operator-included, never authentically included";

/**
 * Builds a root-only, no-side-effect packet for the two Wave 31 populations.
 * It deliberately cannot send mail, access the dashboard, or mutate D1, R2, or Queues.
 *
 * @param {{ tenantId: string, domain: string, forwardedSourceIp: string, platformSourceIp: string, forwardedReportId: string, platformReportId: string }} options
 */
export function createWave31PopulationProofPacket(options) {
  const tenantId = requiredTenantId(options?.tenantId);
  const domain = validateFixtureDomain(options?.domain);
  const forwardedSourceIp = validateSourceIp(options?.forwardedSourceIp);
  const platformSourceIp = validateSourceIp(options?.platformSourceIp);
  const forwardedReportId = validateReportId(options?.forwardedReportId);
  const platformReportId = validateReportId(options?.platformReportId);
  if (forwardedSourceIp === platformSourceIp) {
    throw new Error("Wave 31 population source IPs must be distinct.");
  }
  if (forwardedReportId === platformReportId) {
    throw new Error("Wave 31 population report IDs must be distinct.");
  }
  const population = [
    populationEntry("forwarded", forwardedSourceIp, forwardedReportId, 84),
    populationEntry("platform-remediation", platformSourceIp, platformReportId, 41),
  ];
  const reportIds = population.map(({ reportId }) => reportId);
  return Object.freeze({
    provenance: OPERATOR_INCLUDED,
    tenantId,
    domain,
    population,
    submission: Object.freeze({
      rootOnly: true,
      instruction:
        "Submit each rendered EML through the already-authorized rig. SMTP acceptance is transport evidence only; do not proceed until stored proof passes.",
      renderCommands: population.map(
        ({ kind, sourceIp, reportId }) =>
          `node scripts/dev/render-wave31-population.mjs --kind ${kind} --domain ${domain} --source-ip ${sourceIp} --report-id ${reportId}`,
      ),
    }),
    storedProof: Object.freeze({
      rootOnly: true,
      instruction:
        "Run this read-only D1 query after rig submission. It must return exactly one row per fresh report before any override; accepted SMTP is not stored evidence.",
      sql: storedProofSql(tenantId, reportIds),
    }),
    override: Object.freeze({
      rootOnly: true,
      method: "PUT /api/v1/reports/<stored_report_id>/authenticity-override",
      body: Object.freeze({
        decision: "include",
        reason:
          "Controlled rig population for deployed workflow proof; operator-included, never authentically included.",
      }),
      instruction:
        "An authorized operator applies one override only after stored proof passes. Capture the authenticated response/evidence without printing credentials or identities.",
    }),
    overrideProof: Object.freeze({
      rootOnly: true,
      instruction:
        "Read back the append-only override, effective include disposition, and completed replay before browser proof. This proves operator inclusion, never authenticity.",
      sql: overrideProofSql(tenantId, reportIds),
    }),
    workflows: Object.freeze([
      Object.freeze({
        path: "e2e/wave24-forwarded-mail.spec.mjs",
        requiredEnvironment: Object.freeze(["WAVE31_FIXTURE_DOMAIN", "WAVE31_FORWARD_SOURCE_IP"]),
        command:
          "WAVE31_FIXTURE_DOMAIN=<fixture-domain> WAVE31_FORWARD_SOURCE_IP=<forwarded-source-ip> npx playwright test --config e2e/playwright.config.mjs e2e/wave24-forwarded-mail.spec.mjs",
        provenance: OPERATOR_INCLUDED,
      }),
      Object.freeze({
        path: "e2e/wave24-platform-remediation.spec.mjs",
        requiredEnvironment: Object.freeze(["WAVE31_PLATFORM_SOURCE_IP"]),
        command:
          "WAVE31_PLATFORM_SOURCE_IP=<platform-source-ip> npx playwright test --config e2e/playwright.config.mjs e2e/wave24-platform-remediation.spec.mjs",
        provenance: OPERATOR_INCLUDED,
      }),
    ]),
    teardown: Object.freeze({
      rootOnly: true,
      instruction:
        "After workflow evidence, remove only disposable fixture-domain resources through root-owned teardown. Do not delete reports, raw objects, triage, or override audit history; they are population evidence.",
    }),
  });
}

/** @param {ReturnType<typeof createWave31PopulationProofPacket>} packet @param {readonly Record<string, unknown>[]} rows */
export function verifyWave31StoredRows(packet, rows) {
  verifyRows(
    packet,
    rows,
    "stored before override",
    (row, expected) =>
      row.authenticity_effective_disposition === "exclude" &&
      row.authenticity_excluded_by_default === 1 &&
      row.override_count === 0 &&
      row.unresolved_triage_count === 0 &&
      storedShapeMatches(row, expected),
  );
}

/** @param {ReturnType<typeof createWave31PopulationProofPacket>} packet @param {readonly Record<string, unknown>[]} rows */
export function verifyWave31OverrideRows(packet, rows) {
  verifyRows(
    packet,
    rows,
    "operator-included",
    (row, expected) =>
      row.authenticity_effective_disposition === "include" &&
      row.override_count === 1 &&
      row.include_override_count === 1 &&
      row.override_actor_count === 1 &&
      row.replay_state === "completed" &&
      storedShapeMatches(row, expected),
  );
}

function populationEntry(kind, sourceIp, reportId, messageCount) {
  return Object.freeze({ kind, sourceIp, reportId, messageCount, provenance: OPERATOR_INCLUDED });
}

function storedShapeMatches(row, expected) {
  return (
    row.report_id === expected.reportId &&
    row.policy_domain === expected.domain &&
    row.schema_generation === "rfc9990" &&
    row.record_count === 1 &&
    row.source_ip === expected.sourceIp &&
    row.message_count === expected.messageCount
  );
}

function verifyRows(packet, rows, phase, predicate) {
  if (!Array.isArray(rows) || rows.length !== packet.population.length) {
    throw new Error(`Wave 31 ${phase} proof requires exactly two stored rows.`);
  }
  for (const expected of packet.population) {
    const row = rows.find((candidate) => candidate.report_id === expected.reportId);
    if (row === undefined || !predicate(row, { ...expected, domain: packet.domain })) {
      throw new Error(`Wave 31 ${phase} proof failed for ${expected.kind} population.`);
    }
  }
}

function storedProofSql(tenantId, reportIds) {
  return reportProofSql(
    tenantId,
    reportIds,
    `,
  (SELECT COUNT(*) FROM ingest_triage AS t
   WHERE t.tenant_id = r.tenant_id AND t.r2_key = r.r2_key
     AND t.reprocess_status != 'resolved') AS unresolved_triage_count`,
  );
}

function overrideProofSql(tenantId, reportIds) {
  return reportProofSql(
    tenantId,
    reportIds,
    `,
  (SELECT COUNT(*) FROM report_authenticity_override AS o
   WHERE o.tenant_id = r.tenant_id AND o.report_id = r.id AND o.decision = 'include') AS include_override_count,
  (SELECT COUNT(*) FROM report_authenticity_override AS o
   WHERE o.tenant_id = r.tenant_id AND o.report_id = r.id AND trim(o.actor) <> '') AS override_actor_count,
  (SELECT replay.state FROM report_authenticity_replay AS replay
   WHERE replay.tenant_id = r.tenant_id AND replay.report_id = r.id) AS replay_state`,
  );
}

function reportProofSql(tenantId, reportIds, extraColumns) {
  return `SELECT
  r.id AS stored_report_id,
  r.external_report_id AS report_id,
  lower(r.policy_domain) AS policy_domain,
  r.schema_generation,
  r.record_count,
  r.authenticity_effective_disposition,
  r.authenticity_excluded_by_default,
  d.source_ip,
  d.count AS message_count,
  (SELECT COUNT(*) FROM report_authenticity_override AS o
   WHERE o.tenant_id = r.tenant_id AND o.report_id = r.id) AS override_count${extraColumns}
FROM report AS r
INNER JOIN dmarc_row AS d ON d.tenant_id = r.tenant_id AND d.report_id = r.id
WHERE r.tenant_id = ${sqlLiteral(tenantId)}
  AND r.report_type = 'dmarc-aggregate'
  AND r.external_report_id IN (${reportIds.map(sqlLiteral).join(", ")})
ORDER BY r.external_report_id;`;
}

function requiredTenantId(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Wave 31 proof packet requires a tenant ID.");
  }
  return value.trim();
}

function sqlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function argumentsMap(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing value for ${argument}`);
    values.set(argument.slice(2), value);
    index += 1;
  }
  return values;
}

function required(values, name) {
  const value = values.get(name);
  if (value === undefined || value.trim() === "") throw new Error(`--${name} is required.`);
  return value;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const values = argumentsMap(process.argv.slice(2));
    process.stdout.write(
      `${JSON.stringify(
        createWave31PopulationProofPacket({
          tenantId: required(values, "tenant-id"),
          domain: required(values, "domain"),
          forwardedSourceIp: required(values, "forwarded-source-ip"),
          platformSourceIp: required(values, "platform-source-ip"),
          forwardedReportId: required(values, "forwarded-report-id"),
          platformReportId: required(values, "platform-report-id"),
        }),
        null,
        2,
      )}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
