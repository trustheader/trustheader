import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { InboundCopyMessage } from "../../ingest/inbound/types";
import type { InboundQualityAssessment } from "./verdict-quality";

const DAY_MS = 86_400_000;
const MINIMUM_FIRST_CONTACTS = 5;
const USUAL_LEVEL_MULTIPLE = 3;
const BASELINE_DAYS = 7;
const MINIMUM_BASELINE_DAYS_WITH_MAIL = 4;

/**
 * Records a surge when one receiving channel has far more first contacts in a UTC day than usual.
 * Returns whether the message is part of a surge. Call it once the message's evidence is stored.
 *
 * The usual level comes from the same receiving channel, because a sender known to one monitored
 * domain says nothing about how much new mail another gets. A channel with too few days of mail, or
 * whose receiving domain changed, has no usual level yet: every sender is new, so nothing is recorded.
 *
 * There is one signal for each channel and day. Its count rises with the surge, so that a rule with
 * a higher threshold still sees it, while its id, sender and time stay fixed as the alert's identity.
 */
export async function recordFirstContactSurge(
  database: TenantDatabase,
  message: Pick<
    InboundCopyMessage,
    "tenantId" | "receiptId" | "receivingChannelId" | "receivedAt" | "correspondent"
  >,
  quality: InboundQualityAssessment["status"],
): Promise<boolean> {
  const midnight = Math.floor(Date.parse(message.receivedAt) / DAY_MS) * DAY_MS;
  const day = utcDate(midnight);
  const baselineDays = Array.from({ length: BASELINE_DAYS }, (_, index) =>
    utcDate(midnight - (index + 1) * DAY_MS),
  );
  // Only rows with a sender HMAC can tell a new sender from a known one.
  const counts = (await prepareTenantScoped(
    database,
    message.tenantId,
    `WITH received AS (
       SELECT evidence.tenant_id, evidence.receiving_channel_id,
              max(?4, coalesce(route.updated_at, '')) AS baseline_start
         FROM inbound_evidence AS evidence
         LEFT JOIN inbound_receiving_route_v2 AS route
           ON route.tenant_id = evidence.tenant_id
          AND route.channel_id = evidence.receiving_channel_id
        WHERE evidence.tenant_id = ?1 AND evidence.evidence_id = ?2
          AND evidence.first_contact = 1 AND evidence.receiving_channel_id IS NOT NULL
     )
     SELECT
       (SELECT count(*) FROM inbound_evidence AS today
         WHERE today.tenant_id = received.tenant_id
           AND today.receiving_channel_id = received.receiving_channel_id
           AND today.first_contact = 1
           AND today.received_at >= ?3 AND today.received_at < ?5) AS today,
       (SELECT count(*) FROM inbound_evidence AS earlier
         WHERE earlier.tenant_id = received.tenant_id
           AND earlier.receiving_channel_id = received.receiving_channel_id
           AND earlier.first_contact = 1
           AND earlier.received_at >= received.baseline_start
           AND earlier.received_at < ?3) AS earlier,
       (SELECT count(*) FROM json_each(?6) AS day
         WHERE EXISTS (
           SELECT 1 FROM inbound_evidence AS mail
            WHERE mail.tenant_id = received.tenant_id
              AND mail.receiving_channel_id = received.receiving_channel_id
              AND mail.received_at >= max(day.value, received.baseline_start)
              AND mail.received_at < date(day.value, '+1 day')
              AND mail.header_from_hmac IS NOT NULL
         )) AS days_with_mail
     FROM received`,
    [
      message.receiptId,
      day,
      utcDate(midnight - BASELINE_DAYS * DAY_MS),
      utcDate(midnight + DAY_MS),
      JSON.stringify(baselineDays),
    ],
  ).first()) as { today: number; earlier: number; days_with_mail: number } | null;
  if (
    counts === null ||
    counts.today < MINIMUM_FIRST_CONTACTS ||
    counts.days_with_mail < MINIMUM_BASELINE_DAYS_WITH_MAIL
  ) {
    return false;
  }
  const usual = counts.earlier / counts.days_with_mail;
  if (counts.today < usual * USUAL_LEVEL_MULTIPLE) return false;

  const id = `first-contact-surge:${message.receivingChannelId ?? ""}:${day}`;
  await prepareTenantScoped(
    database,
    message.tenantId,
    `INSERT INTO inbound_signal (
       tenant_id, signal_id, kind, subject_correspondent_domain,
       evidence_json, observed_at, dedupe_key, receiving_channel_id, quality_status
     ) VALUES (?1, ?2, 'first-contact-surge', ?3, ?4, ?5, ?2, ?6, ?7)
     ON CONFLICT DO UPDATE SET evidence_json = excluded.evidence_json
       WHERE json_extract(excluded.evidence_json, '$.firstContactMessages')
           > json_extract(inbound_signal.evidence_json, '$.firstContactMessages')`,
    [
      id,
      message.correspondent.senderDomain.toLowerCase(),
      JSON.stringify({
        firstContactMessages: counts.today,
        day,
        usualFirstContactsPerDay: Math.round(usual * 10) / 10,
        baselineDaysWithMail: counts.days_with_mail,
      }),
      message.receivedAt,
      message.receivingChannelId,
      quality,
    ],
  ).run();
  return true;
}

function utcDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}
