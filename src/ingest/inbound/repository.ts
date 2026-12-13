import { isInboundCorrespondentDomain } from "./addressing";
import {
  AuthenticationHeaderError,
  parseAuthenticationEvidence,
  plainAuthenticationResultsDialect,
} from "./authentication-results";
import { INBOUND_ORIGINAL_WINDOW_MS } from "./original-message";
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
    // Claim within the same write transaction as evidence and correspondent
    // accounting. Pending and duplicate receipts cannot shadow another copy.
    database
      .prepare(`UPDATE inbound_original_receipt AS incoming SET disposition = 'duplicate'
      WHERE incoming.tenant_id = ? AND incoming.receipt_id = ? AND incoming.disposition = 'pending'
        AND EXISTS (
          SELECT 1 FROM inbound_original_receipt AS canonical
          WHERE canonical.tenant_id = incoming.tenant_id
            AND canonical.observation_hmac = incoming.observation_hmac
            AND canonical.disposition = 'canonical'
            AND canonical.received_at_ms BETWEEN incoming.received_at_ms - ? AND incoming.received_at_ms + ?
        )`)
      .bind(
        message.tenantId,
        message.receiptId,
        INBOUND_ORIGINAL_WINDOW_MS,
        INBOUND_ORIGINAL_WINDOW_MS,
      ),
    database
      .prepare(`INSERT INTO correspondent (
        tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count,
        envelope_sender_hmac, header_from_hmac
      ) SELECT ?, ?, ?, ?, 1, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM inbound_evidence
           WHERE tenant_id = ? AND evidence_id = ?
        ) AND ${unsettledOriginalReceipt}
      ON CONFLICT (tenant_id, sender_domain) DO UPDATE SET
        first_seen_at = min(correspondent.first_seen_at, excluded.first_seen_at),
        last_seen_at = max(correspondent.last_seen_at, excluded.last_seen_at),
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
        message.tenantId,
        message.receiptId,
      ),
    database
      .prepare(`INSERT INTO inbound_evidence (
        tenant_id, evidence_id, correspondent_sender_domain, received_at,
        classification, dimensions_json, verdicts_json, verdict_provenance
        , envelope_sender_hmac, header_from_hmac, display_name_mismatch, receiving_channel_id, first_contact
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        CASE WHEN ? IS NULL THEN 0 ELSE NOT EXISTS (
          SELECT 1 FROM inbound_evidence
           WHERE tenant_id = ? AND header_from_hmac = ?
        ) END
      WHERE ${unsettledOriginalReceipt}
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
        message.tenantId,
        message.receiptId,
      ),
    // Keep canonical and duplicate dispositions until the Queue replay horizon,
    // independently of how soon the evidence itself is expired.
    database
      .prepare(`UPDATE inbound_original_receipt SET disposition = 'canonical'
      WHERE tenant_id = ? AND receipt_id = ? AND disposition = 'pending'`)
      .bind(message.tenantId, message.receiptId),
  ]);
}

const unsettledOriginalReceipt = `NOT EXISTS (
  SELECT 1 FROM inbound_original_receipt
  WHERE tenant_id = ? AND receipt_id = ? AND disposition != 'pending'
)`;

/** Resume downstream analysis only for a receipt that still has its own evidence row. */
export async function hasInboundEvidence(
  database: Pick<InboundEvidenceDatabase, "prepare">,
  message: Pick<InboundCopyMessage, "tenantId" | "receiptId">,
): Promise<boolean> {
  const retained = await database
    .prepare("SELECT 1 AS present FROM inbound_evidence WHERE tenant_id = ? AND evidence_id = ?")
    .bind(message.tenantId, message.receiptId)
    .first<{ present: number }>();
  return retained?.present === 1;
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
