import { isInboundCorrespondentDomain } from "./addressing";
import {
  AuthenticationHeaderError,
  parseAuthenticationEvidence,
  plainAuthenticationResultsDialect,
} from "./authentication-results";
import { isInboundSenderHmac } from "./sender-evidence";
import type { InboundCopyMessage, ParsedInboundVerdict } from "./types";
import type { InboundQualityAssessment } from "../../features/inbound/verdict-quality";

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
  if (
    !isInboundCorrespondentDomain(senderDomain) ||
    message.headers.senderDomain?.toLowerCase() !== senderDomain
  ) {
    throw new Error("inbound-correspondent-domain-invalid");
  }
  if (verdicts.length > 32 || verdicts.some((verdict) => !isVerdict(verdict))) {
    throw new Error("inbound-verdicts-invalid");
  }
  const envelopeSenderHmac = message.correspondent.envelopeSenderHmac ?? null;
  const headerFromHmac = message.correspondent.headerFromHmac ?? null;
  if (
    !(
      (envelopeSenderHmac === null && headerFromHmac === null) ||
      (isInboundSenderHmac(envelopeSenderHmac) && isInboundSenderHmac(headerFromHmac))
    )
  ) {
    throw new Error("inbound-sender-hmac-invalid");
  }
  const displayNameMismatch = message.displayNameMismatch ?? "unassessable";
  const dimensions = JSON.stringify({
    recipientDomains: message.headers.recipientDomains,
    classification: message.classification,
    authenticationResults: plainAuthenticationResultsProjection(message),
    arcAuthenticationResults: message.headers.arcAuthenticationResults,
    arcSeals: message.headers.arcSeals,
    listIdDomains: message.headers.listIdDomains,
  });
  const persistedVerdicts = JSON.stringify(verdicts);
  await database.batch([
    database
      .prepare(`INSERT INTO correspondent (
        tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count,
        envelope_sender_hmac, header_from_hmac
      ) SELECT ?, ?, ?, ?, 1, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM inbound_evidence
           WHERE tenant_id = ? AND evidence_id = ?
        )
      ON CONFLICT (tenant_id, sender_domain) DO UPDATE SET
        last_seen_at = excluded.last_seen_at,
        observed_count = correspondent.observed_count + 1,
        envelope_sender_hmac = COALESCE(excluded.envelope_sender_hmac, correspondent.envelope_sender_hmac),
        header_from_hmac = COALESCE(excluded.header_from_hmac, correspondent.header_from_hmac)`)
      .bind(
        message.tenantId,
        senderDomain,
        message.receivedAt,
        message.receivedAt,
        envelopeSenderHmac,
        headerFromHmac,
        message.tenantId,
        message.receiptId,
      ),
    database
      .prepare(`INSERT INTO inbound_evidence (
        tenant_id, evidence_id, correspondent_sender_domain, received_at,
        classification, dimensions_json, verdicts_json, verdict_provenance
        , envelope_sender_hmac, header_from_hmac, display_name_mismatch, receiving_channel_id, first_contact
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        CASE WHEN ? IS NULL THEN 0 ELSE NOT EXISTS (
          SELECT 1 FROM inbound_evidence
           WHERE tenant_id = ? AND header_from_hmac = ?
        ) END)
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
        envelopeSenderHmac,
        headerFromHmac,
        displayNameMismatch,
        message.receivingChannelId,
        headerFromHmac,
        message.tenantId,
        headerFromHmac,
      ),
  ]);
}

export async function writeInboundEvidenceQuality(
  database: Pick<InboundEvidenceDatabase, "prepare">,
  tenantId: string,
  receiptId: string,
  receivingChannelId: string | null,
  quality: Pick<InboundQualityAssessment, "status" | "reason">,
): Promise<void> {
  // The receipt and its trusted channel must agree; never relabel an existing
  // observation using a newer assessment or an unrelated Queue delivery.
  const status = receivingChannelId === null ? "unavailable" : quality.status;
  const reason = receivingChannelId === null ? "unattributed-inbound-message" : quality.reason;
  await database
    .prepare(`UPDATE inbound_evidence
    SET receiving_channel_id = ?, quality_status = ?, quality_reason = ?
    WHERE tenant_id = ? AND evidence_id = ? AND receiving_channel_id IS ?
      AND quality_status IS NULL`)
    .bind(receivingChannelId, status, reason, tenantId, receiptId, receivingChannelId)
    .run();
}

function plainAuthenticationResultsProjection(message: InboundCopyMessage): {
  readonly headerCount: number;
  readonly verdicts: readonly ParsedInboundVerdict[];
} {
  const verdicts: ParsedInboundVerdict[] = [];
  for (const value of message.headers.authenticationResults) {
    try {
      const parsed = parseAuthenticationEvidence(
        { authenticationResults: [value] },
        // The route policy relaxes the grammar only for a header carrying the
        // provider's own authserv-id; see plainAuthenticationResultsDialect.
        { dialect: plainAuthenticationResultsDialect(value, message.authenticationEvidencePolicy) },
      );
      verdicts.push(
        ...parsed.observations.map(({ method, result }) => ({
          method,
          result,
          provenance: message.verdictProvenance,
        })),
      );
    } catch (error: unknown) {
      if (!(error instanceof AuthenticationHeaderError)) throw error;
      verdicts.push({
        method: "authentication",
        result: "malformed",
        provenance: message.verdictProvenance,
      });
    }
  }
  return {
    headerCount: message.headers.authenticationResults.length,
    verdicts: verdicts.slice(0, 32),
  };
}

function isVerdict(verdict: ParsedInboundVerdict): boolean {
  return (
    verdict.provenance === "unverified-channel" &&
    /^[a-z][a-z0-9-]{0,31}$/.test(verdict.method) &&
    /^[a-z][a-z0-9-]{0,31}$/.test(verdict.result)
  );
}
