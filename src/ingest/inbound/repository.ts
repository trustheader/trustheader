import type { InboundCopyMessage, ParsedInboundVerdict } from "./types";

export interface InboundEvidenceDatabase {
  batch(statements: D1PreparedStatement[]): Promise<unknown>;
  prepare(sql: string): D1PreparedStatement;
}

export async function writeInboundEvidence(
  database: InboundEvidenceDatabase,
  message: InboundCopyMessage,
  verdicts: readonly ParsedInboundVerdict[],
): Promise<void> {
  const senderDomain = message.correspondent.senderDomain.toLowerCase();
  if (!isDomain(senderDomain) || message.headers.senderDomain?.toLowerCase() !== senderDomain) {
    throw new Error("inbound-correspondent-domain-invalid");
  }
  if (verdicts.length > 32 || verdicts.some((verdict) => !isVerdict(verdict))) {
    throw new Error("inbound-verdicts-invalid");
  }
  const dimensions = JSON.stringify({
    recipientDomains: message.headers.recipientDomains,
    classification: message.classification,
    arcAuthenticationResults: message.headers.arcAuthenticationResults,
    arcSeals: message.headers.arcSeals,
    listIdDomains: message.headers.listIdDomains,
  });
  const persistedVerdicts = JSON.stringify(verdicts);
  await database.batch([
    database
      .prepare(`INSERT INTO correspondent (
        tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count
      ) SELECT ?, ?, ?, ?, 1
        WHERE NOT EXISTS (
          SELECT 1 FROM inbound_evidence
           WHERE tenant_id = ? AND evidence_id = ?
        )
      ON CONFLICT (tenant_id, sender_domain) DO UPDATE SET
        last_seen_at = excluded.last_seen_at,
        observed_count = correspondent.observed_count + 1`)
      .bind(
        message.tenantId,
        senderDomain,
        message.receivedAt,
        message.receivedAt,
        message.tenantId,
        message.receiptId,
      ),
    database
      .prepare(`INSERT INTO inbound_evidence (
        tenant_id, evidence_id, correspondent_sender_domain, received_at,
        classification, dimensions_json, verdicts_json, verdict_provenance
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, evidence_id) DO NOTHING`)
      .bind(
        message.tenantId,
        message.receiptId,
        senderDomain,
        message.receivedAt,
        message.classification,
        dimensions,
        persistedVerdicts,
        message.verdictProvenance,
      ),
  ]);
}

function isDomain(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

function isVerdict(verdict: ParsedInboundVerdict): boolean {
  return (
    verdict.provenance === "unverified-channel" &&
    /^[a-z][a-z0-9-]{0,31}$/.test(verdict.method) &&
    /^[a-z][a-z0-9-]{0,31}$/.test(verdict.result)
  );
}
