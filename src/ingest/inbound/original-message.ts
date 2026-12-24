import type { InboundCopyMessage } from "./types";

/** Compare immutable receipt times, not Queue order, dates from mail, or a time bucket. */
export const INBOUND_ORIGINAL_WINDOW_MS = 30 * 60 * 1_000;
const RECEIPT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1_000;
const EXPIRY_BATCH_SIZE = 256;
/** The header scan carries at most this many characters of one candidate field. */
export const MAX_INBOUND_MESSAGE_ID_LENGTH = 998;
const DOT_ATOM = /^[a-zA-Z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-zA-Z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/u;

/** Keep only an unambiguous, bounded Message-ID. Unsupported forms are never a rejection. */
function usableMessageId(value: string | null): string | null {
  if (value === null || value.length > MAX_INBOUND_MESSAGE_ID_LENGTH) return null;
  const trimmed = trimHorizontalWhitespace(value);
  if (!trimmed.startsWith("<") || !trimmed.endsWith(">")) return null;
  const [left, right, extra] = trimmed.slice(1, -1).split("@");
  if (left === undefined || right === undefined || extra !== undefined) return null;
  // No case folding: two distinct identifiers must not be merged.
  return DOT_ATOM.test(left) && DOT_ATOM.test(right) ? trimmed : null;
}

function trimHorizontalWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

/** Stage a correlation hint under the immutable Queue receipt without changing the payload. */
export async function rememberInboundOriginal(
  database: Pick<D1Database, "prepare">,
  message: InboundCopyMessage,
  rawMessageId: string | null,
  readSecret: () => Promise<string>,
): Promise<void> {
  const messageId = usableMessageId(rawMessageId);
  const receivedAt = Date.parse(message.receivedAt);
  // Without both sender identities we cannot establish equivalent correspondents.
  const { senderDomain, envelopeSenderHmac, headerFromHmac } = message.correspondent;
  if (
    messageId === null ||
    !Number.isSafeInteger(receivedAt) ||
    receivedAt < 0 ||
    envelopeSenderHmac === undefined ||
    headerFromHmac === undefined
  )
    return;

  try {
    const encoder = new TextEncoder();
    const secret = await readSecret();
    if (secret.length === 0) throw new Error("inbound-original-hmac-key-unavailable");
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const original = await hmac(key, encoder, [
      "inbound-original-id-v1",
      message.tenantId,
      messageId,
    ]);
    const observation = await hmac(key, encoder, [
      "inbound-original-observation-v1",
      message.tenantId,
      original,
      message.receivingChannelId,
      senderDomain,
      envelopeSenderHmac,
      headerFromHmac,
      message.classification,
      message.displayNameMismatch,
      message.authenticationEvidencePolicy,
      message.verdictProvenance,
      message.headers.senderDomain,
      message.headers.recipientDomains,
      message.headers.listIdDomains,
      message.headers.authenticationResults,
      message.headers.receivedSpf,
      message.headers.arcAuthenticationResults,
      message.headers.arcSeals,
    ]);
    await database
      .prepare(`INSERT INTO inbound_original_receipt
      (tenant_id, receipt_id, received_at_ms, observation_hmac) VALUES (?, ?, ?, ?)
      ON CONFLICT (tenant_id, receipt_id) DO NOTHING`)
      .bind(message.tenantId, message.receiptId, receivedAt, observation)
      .run();
  } catch {
    // This additional correlation hint is not admission authority. If it is
    // unavailable, still admit the already-qualified copy under its receipt ID.
    console.warn(JSON.stringify({ event: "inbound-original-correlation-unavailable" }));
  }
}

async function hmac(key: CryptoKey, encoder: TextEncoder, parts: readonly unknown[]) {
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Expire one bounded page, including pending hints left by a failed Queue send. */
export async function expireInboundOriginalReceipts(
  database: Pick<D1Database, "prepare">,
  now: Date,
): Promise<void> {
  const cutoff = now.getTime() - RECEIPT_LIFETIME_MS;
  await database
    .prepare(`DELETE FROM inbound_original_receipt
    WHERE (tenant_id, receipt_id) IN (
      SELECT tenant_id, receipt_id FROM inbound_original_receipt
      WHERE received_at_ms <= ?
      ORDER BY received_at_ms
      LIMIT ?
    )`)
    .bind(cutoff, EXPIRY_BATCH_SIZE)
    .run();
}
