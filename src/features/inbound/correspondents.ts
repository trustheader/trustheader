import type { SourceDatabase } from "../sources/repository";

import type { ArcEvidence, Correspondent } from "./read-model";

interface EvidenceRow {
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

export async function loadCorrespondents(
  database: SourceDatabase,
  tenantId: string,
): Promise<readonly Correspondent[]> {
  const tenant = requiredTenant(tenantId);
  const rows = await database.all<EvidenceRow>({
    sql: `
      SELECT correspondent.tenant_id, correspondent.sender_domain,
             correspondent.first_seen_at, correspondent.last_seen_at,
             evidence.evidence_id, evidence.received_at,
             evidence.dimensions_json, evidence.verdicts_json, evidence.first_contact
      FROM correspondent
      LEFT JOIN inbound_evidence AS evidence
        ON evidence.tenant_id = correspondent.tenant_id
       AND evidence.correspondent_sender_domain = correspondent.sender_domain
      WHERE correspondent.tenant_id = ?
      ORDER BY correspondent.sender_domain, evidence.received_at, evidence.evidence_id
    `,
    params: [tenant],
  });
  if (rows.some((row) => row.tenant_id !== tenant)) {
    throw new Error("Inbound correspondent query crossed the tenant boundary.");
  }

  const grouped = new Map<string, EvidenceRow[]>();
  for (const row of rows)
    grouped.set(row.sender_domain, [...(grouped.get(row.sender_domain) ?? []), row]);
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
    volume += 1;
    if (row.first_contact === 1) firstContact = true;
    const dimensions = parseDimensions(row.dimensions_json);
    const forwarded =
      dimensions.arcAuthenticationResults.length > 0 || dimensions.arcSeals.length > 0;
    const mailingList = dimensions.listIdDomains.length > 0;
    if (forwarded) forwardedVolume += 1;
    if (mailingList) listVolume += 1;
    if (forwarded || mailingList) {
      arcEvidence.push(
        Object.freeze({
          receivedAt: row.received_at,
          authenticationResults: dimensions.arcAuthenticationResults,
          seals: dimensions.arcSeals,
          listIdDomains: dimensions.listIdDomains,
          postureExclusion: exclusionFor(forwarded, mailingList),
        }),
      );
      continue;
    }
    verdictMix[verdictBucket(row.verdicts_json)] += 1;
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
