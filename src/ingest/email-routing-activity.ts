import {
  createEmailRoutingReceiptAuthenticationEvidence,
  type InboundReportEnvelope,
  type TrustedAuthenticationEvidence,
} from "./authenticity-provenance";

export const EMAIL_ROUTING_ACTIVITY_RECEIPT_WINDOW_MS = 5 * 60 * 1000;
export const EMAIL_ROUTING_ACTIVITY_TIMEOUT_MS = 5_000;

export interface EmailRoutingActivityLookupRequest {
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  readonly messageId: string | null;
  readonly receivedAfter: string;
  readonly receivedBefore: string;
}

/**
 * Trusted platform boundary for Email Routing activity.
 *
 * An implementation must return platform-owned SMTP envelope fields. MIME
 * `From` and `To` fields, including the GraphQL activity dataset's currently
 * documented `from` and `to` fields, do not satisfy this interface.
 */
export interface EmailRoutingActivitySource {
  lookup(request: EmailRoutingActivityLookupRequest, signal: AbortSignal): Promise<unknown>;
}

export type EmailRoutingActivityResolutionStatus =
  | "matched"
  | "zero-match"
  | "multiple-match"
  | "malformed-response"
  | "timeout"
  | "unavailable";

export interface EmailRoutingActivityResolution {
  readonly status: EmailRoutingActivityResolutionStatus;
  readonly evidence: TrustedAuthenticationEvidence;
}

export interface EmailRoutingActivityResolutionOptions {
  readonly timeoutMs?: number;
}

interface EmailRoutingActivityRecord {
  readonly eventId: string;
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  readonly messageId: string | null;
  readonly observedAt: string;
  readonly authenticationVerdict: "pass" | "fail";
}

const LOOKUP_TIMEOUT = Symbol("email-routing-activity-timeout");

export async function resolveEmailRoutingActivityAuthentication(
  source: EmailRoutingActivitySource,
  envelope: InboundReportEnvelope,
  options: EmailRoutingActivityResolutionOptions = {},
): Promise<EmailRoutingActivityResolution> {
  const receivedAt = Date.parse(envelope.receivedAt);
  if (!isRfc3339(envelope.receivedAt) || !Number.isFinite(receivedAt)) {
    return {
      status: "malformed-response",
      evidence: {
        provenance: null,
        senderAuthentication: "unknown",
        spfAligned: null,
        dkimAligned: null,
        reasonCode: "email-routing-receipt-unavailable",
      },
    };
  }
  const unavailable = createEmailRoutingReceiptAuthenticationEvidence(envelope);

  const timeoutMs = positiveMilliseconds(options.timeoutMs ?? EMAIL_ROUTING_ACTIVITY_TIMEOUT_MS);
  const receivedAfter = receivedAt - EMAIL_ROUTING_ACTIVITY_RECEIPT_WINDOW_MS;
  const receivedBefore = receivedAt + EMAIL_ROUTING_ACTIVITY_RECEIPT_WINDOW_MS;
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    const lookup = source.lookup(
      {
        envelopeFrom: envelope.envelopeFrom,
        envelopeTo: envelope.envelopeTo,
        messageId: envelope.messageId,
        receivedAfter: new Date(receivedAfter).toISOString(),
        receivedBefore: new Date(receivedBefore).toISOString(),
      },
      controller.signal,
    );
    const timedOut = new Promise<typeof LOOKUP_TIMEOUT>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        resolve(LOOKUP_TIMEOUT);
      }, timeoutMs);
    });
    const response = await Promise.race([lookup, timedOut]);
    if (response === LOOKUP_TIMEOUT) {
      return { status: "timeout", evidence: unavailable };
    }
    if (!Array.isArray(response)) {
      return { status: "malformed-response", evidence: unavailable };
    }

    const records: EmailRoutingActivityRecord[] = [];
    for (const value of response) {
      const record = parseActivityRecord(value);
      if (record === null) {
        return { status: "malformed-response", evidence: unavailable };
      }
      records.push(record);
    }

    const matches = records.filter((record) =>
      matchesEnvelope(record, envelope, receivedAfter, receivedBefore),
    );
    if (matches.length === 0) {
      return { status: "zero-match", evidence: unavailable };
    }
    if (matches.length !== 1) {
      return { status: "multiple-match", evidence: unavailable };
    }

    const match = matches[0];
    if (match === undefined) {
      return { status: "zero-match", evidence: unavailable };
    }
    return {
      status: "matched",
      evidence: {
        provenance: {
          source: "email-routing-activity",
          sourceEventId: match.eventId,
          observedAt: match.observedAt,
        },
        senderAuthentication: match.authenticationVerdict,
        spfAligned: null,
        dkimAligned: null,
        reasonCode: "email-routing-activity-matched",
      },
    };
  } catch {
    return { status: "unavailable", evidence: unavailable };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function parseActivityRecord(value: unknown): EmailRoutingActivityRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const eventId = record.eventId;
  const envelopeFrom = record.envelopeFrom;
  const envelopeTo = record.envelopeTo;
  const messageId = record.messageId;
  const observedAt = record.observedAt;
  const authenticationVerdict = record.authenticationVerdict;
  if (
    typeof eventId !== "string" ||
    eventId.trim() === "" ||
    typeof envelopeFrom !== "string" ||
    typeof envelopeTo !== "string" ||
    (typeof messageId !== "string" && messageId !== null) ||
    typeof observedAt !== "string" ||
    !isRfc3339(observedAt) ||
    !Number.isFinite(Date.parse(observedAt)) ||
    (authenticationVerdict !== "pass" && authenticationVerdict !== "fail")
  ) {
    return null;
  }
  return {
    eventId,
    envelopeFrom,
    envelopeTo,
    messageId,
    observedAt,
    authenticationVerdict,
  };
}

function matchesEnvelope(
  record: EmailRoutingActivityRecord,
  envelope: InboundReportEnvelope,
  receivedAfter: number,
  receivedBefore: number,
): boolean {
  const observedAt = Date.parse(record.observedAt);
  return (
    record.envelopeFrom === envelope.envelopeFrom &&
    record.envelopeTo === envelope.envelopeTo &&
    envelope.messageId !== null &&
    record.messageId === envelope.messageId &&
    observedAt >= receivedAfter &&
    observedAt <= receivedBefore
  );
}

function isRfc3339(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
}

function positiveMilliseconds(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Email Routing activity timeout must be positive.");
  }
  return value;
}
