import type { SourceDatabase } from "../sources/repository";

import type { ArcEvidence, Correspondent } from "./read-model";

interface EvidenceRow {
  readonly forwarded?: number;
  readonly mailing_list?: number;
  readonly copies?: number;
  readonly example_position?: number;
  readonly tenant_id: string;
  readonly sender_domain: string;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
  readonly evidence_id: string | null;
  readonly received_at: string | null;
  readonly dimensions_json: string | null;
  readonly verdicts_json: string | null;
  readonly first_contact: number | null;
}

interface EvidenceDimensions {
  readonly arcAuthenticationResults: readonly string[];
  readonly arcSeals: readonly string[];
  readonly listIdDomains: readonly string[];
}

type VerdictBucket = keyof Correspondent["verdictMix"];

const MAX_CORRESPONDENTS = 200;
const MAX_ARC_EXAMPLES = 2_000;
const MAX_ARC_EVIDENCE_PER_CORRESPONDENT = 32;

export async function loadCorrespondents(
  database: SourceDatabase,
  tenantId: string,
  domain: string | null = null,
): Promise<readonly Correspondent[]> {
  const tenant = requiredTenant(tenantId);
  // Summarise all retained copies. Only the newest ARC and list examples need raw dimensions.
  const rows = await database.all<EvidenceRow>({
    sql: `
      WITH recent_correspondents AS (
        SELECT tenant_id, sender_domain, first_seen_at, last_seen_at
        FROM correspondent
        WHERE tenant_id = ? ${domain === null ? "" : "AND sender_domain = ?"}
        ORDER BY last_seen_at DESC, sender_domain ASC
        LIMIT ?
      ), classified AS (
        SELECT c.tenant_id, c.sender_domain, c.first_seen_at, c.last_seen_at,
               e.evidence_id, e.received_at, e.first_contact,
               e.dimensions_json,
               CASE WHEN length(CAST(e.verdicts_json AS BLOB)) <= 8192
                 THEN e.verdicts_json END AS verdicts_json
        FROM recent_correspondents AS c
        LEFT JOIN inbound_evidence AS e INDEXED BY inbound_evidence_by_correspondent_received
          ON e.tenant_id = c.tenant_id AND e.correspondent_sender_domain = c.sender_domain
      ), buckets AS (
        SELECT *,
          (coalesce(json_array_length(dimensions_json,'$.arcAuthenticationResults'),0) > 0
            OR coalesce(json_array_length(dimensions_json,'$.arcSeals'),0) > 0) AS forwarded,
          coalesce(json_array_length(dimensions_json,'$.listIdDomains'),0) > 0 AS mailing_list,
          (SELECT MAX(CASE lower(trim(json_extract(v.value,'$.result')))
             WHEN 'fail' THEN 3 WHEN 'pass' THEN 2 WHEN 'none' THEN 1 ELSE 0 END)
           FROM json_each(verdicts_json) AS v
           WHERE v.type = 'object' AND lower(trim(json_extract(v.value,'$.method'))) = 'dmarc'
          ) AS verdict
        FROM classified
      ), ranked AS (
        SELECT tenant_id, sender_domain, evidence_id, first_contact, forwarded, mailing_list, verdict,
          row_number() OVER (
          PARTITION BY sender_domain ORDER BY (forwarded OR mailing_list) DESC,
          received_at DESC, evidence_id DESC
        ) AS position
        FROM buckets
      ), grouped AS (
        SELECT tenant_id, sender_domain, forwarded, mailing_list, min(evidence_id) AS evidence_id,
               max(first_contact) AS first_contact, count(evidence_id) AS copies,
               CASE WHEN (forwarded OR mailing_list)
                 AND position <= min(${MAX_ARC_EVIDENCE_PER_CORRESPONDENT}, ? / (SELECT count(*) FROM recent_correspondents))
                 THEN position ELSE 0 END AS example_position
        FROM ranked
        GROUP BY tenant_id, sender_domain, forwarded, mailing_list, verdict, example_position
      )
      SELECT c.tenant_id, c.sender_domain, c.first_seen_at, c.last_seen_at,
             g.evidence_id, g.first_contact, g.copies, g.forwarded, g.mailing_list, g.example_position, e.received_at,
             CASE WHEN length(CAST(e.dimensions_json AS BLOB)) <= 8192 THEN e.dimensions_json END AS dimensions_json,
             CASE WHEN length(CAST(e.verdicts_json AS BLOB)) <= 8192 THEN e.verdicts_json END AS verdicts_json
      FROM recent_correspondents AS c
      JOIN grouped AS g ON g.tenant_id = c.tenant_id AND g.sender_domain = c.sender_domain
      LEFT JOIN inbound_evidence AS e ON e.tenant_id = g.tenant_id AND e.evidence_id = g.evidence_id
      ORDER BY c.last_seen_at DESC, c.sender_domain, e.received_at DESC, g.evidence_id DESC
    `,
    params: [tenant, ...(domain === null ? [] : [domain]), MAX_CORRESPONDENTS, MAX_ARC_EXAMPLES],
  });
  if (rows.some((row) => row.tenant_id !== tenant)) {
    throw new Error("Inbound correspondent query crossed the tenant boundary.");
  }

  const grouped = new Map<string, EvidenceRow[]>();
  for (const row of rows) {
    let bucket = grouped.get(row.sender_domain);
    if (bucket === undefined) {
      bucket = [];
      grouped.set(row.sender_domain, bucket);
    }
    bucket.push(row);
  }
  return Object.freeze(
    [...grouped.values()]
      .map((evidence) => correspondentFromRows(evidence))
      .sort(
        (left, right) =>
          right.lastSeenAt.localeCompare(left.lastSeenAt) ||
          left.domain.localeCompare(right.domain),
      ),
  );
}

function correspondentFromRows(rows: readonly EvidenceRow[]): Correspondent {
  const first = rows[0];
  if (first === undefined) throw new Error("Inbound correspondent projection is empty.");
  const verdictMix = { pass: 0, fail: 0, none: 0, notAssessable: 0 };
  let volume = 0;
  let forwardedVolume = 0;
  let listVolume = 0;
  const arcEvidence: ArcEvidence[] = [];
  let firstContact = false;

  for (const row of rows) {
    if (row.evidence_id === null || row.received_at === null) continue;
    const copies = row.copies ?? 1;
    volume += copies;
    if (row.first_contact === 1) firstContact = true;
    const dimensions = parseDimensions(row.dimensions_json);
    // Classification survives even when oversized example data is omitted.
    const forwarded =
      row.forwarded === 1 ||
      dimensions.arcAuthenticationResults.length > 0 ||
      dimensions.arcSeals.length > 0;
    const mailingList = row.mailing_list === 1 || dimensions.listIdDomains.length > 0;
    if (forwarded) forwardedVolume += copies;
    if (mailingList) listVolume += copies;
    if (forwarded || mailingList) {
      if (row.example_position !== 0 && arcEvidence.length < MAX_ARC_EVIDENCE_PER_CORRESPONDENT) {
        arcEvidence.push(
          Object.freeze({
            receivedAt: row.received_at,
            authenticationResults: dimensions.arcAuthenticationResults,
            seals: dimensions.arcSeals,
            listIdDomains: dimensions.listIdDomains,
            postureExclusion: exclusionFor(forwarded, mailingList),
          }),
        );
      }
      continue;
    }
    verdictMix[verdictBucket(row.verdicts_json)] += copies;
  }

  return Object.freeze({
    domain: first.sender_domain,
    firstSeenAt: first.first_seen_at,
    lastSeenAt: first.last_seen_at,
    volume,
    verdictMix: Object.freeze(verdictMix),
    forwardedVolume,
    listVolume,
    firstContact,
    arcEvidence: Object.freeze(arcEvidence),
  });
}

function parseDimensions(value: string | null): EvidenceDimensions {
  if (value === null) return emptyDimensions();
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return emptyDimensions();
    const record = parsed as Record<string, unknown>;
    return {
      arcAuthenticationResults: boundedStrings(record.arcAuthenticationResults),
      arcSeals: boundedStrings(record.arcSeals),
      listIdDomains: boundedStrings(record.listIdDomains),
    };
  } catch {
    return emptyDimensions();
  }
}

function emptyDimensions(): EvidenceDimensions {
  return { arcAuthenticationResults: [], arcSeals: [], listIdDomains: [] };
}

function boundedStrings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? Object.freeze(value.filter((item): item is string => typeof item === "string").slice(0, 16))
    : [];
}

function verdictBucket(value: string | null): VerdictBucket {
  if (value === null) return "notAssessable";
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return "notAssessable";
    const results = parsed
      .map((verdict) =>
        verdict !== null &&
        typeof verdict === "object" &&
        typeof verdict.method === "string" &&
        verdict.method.trim().toLowerCase() === "dmarc" &&
        typeof verdict.result === "string"
          ? verdict.result.trim().toLowerCase()
          : null,
      )
      .filter((result): result is string => result !== null);
    // A DMARC result is the evaluated authentication-and-alignment verdict.
    // A passing SPF or DKIM observation cannot turn a DMARC failure into a pass.
    if (results.includes("fail")) return "fail";
    if (results.includes("pass")) return "pass";
    if (results.includes("none")) return "none";
  } catch {
    // Unparseable persisted evidence is explicitly not assessable.
  }
  return "notAssessable";
}

function exclusionFor(forwarded: boolean, mailingList: boolean): ArcEvidence["postureExclusion"] {
  if (forwarded && mailingList) return "forwarded-and-list";
  return forwarded ? "forwarded" : "list";
}

function requiredTenant(value: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error("Inbound correspondent tenant is required.");
  return normalized;
}
