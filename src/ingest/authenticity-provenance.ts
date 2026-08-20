import type { ReportAuthenticationProvenance } from '../shared/types';
import type { SenderAuthenticationResult } from './authenticity';

export interface InboundReportEnvelope {
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  readonly messageId: string | null;
  readonly receivedAt: string;
}

export interface EmailRoutingActivityRecord {
  readonly eventId: string;
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  readonly messageId: string | null;
  readonly observedAt: string;
  readonly senderAuthentication: SenderAuthenticationResult;
  readonly spfAligned: boolean | null;
  readonly dkimAligned: boolean | null;
}

export type EmailRoutingActivityLookup =
  | {
      readonly status: 'available';
      readonly records: readonly EmailRoutingActivityRecord[];
    }
  | { readonly status: 'unavailable' };

export interface TrustedAuthenticationEvidence {
  readonly provenance: ReportAuthenticationProvenance | null;
  readonly senderAuthentication: SenderAuthenticationResult;
  readonly spfAligned: boolean | null;
  readonly dkimAligned: boolean | null;
  readonly reasonCode:
    | 'email-routing-activity-matched'
    | 'email-routing-activity-absent'
    | 'email-routing-activity-ambiguous'
    | 'email-routing-activity-unavailable'
    | 'operator-upload';
}

export function resolveTrustedAuthenticationEvidence(
  envelope: InboundReportEnvelope,
  lookup: EmailRoutingActivityLookup,
  matchWindowMs: number,
): TrustedAuthenticationEvidence {
  if (!Number.isFinite(matchWindowMs) || matchWindowMs <= 0) {
    throw new Error('Email Routing activity match window must be positive.');
  }
  if (lookup.status === 'unavailable') {
    return unknownEvidence('email-routing-activity-unavailable');
  }
  const receivedAt = Date.parse(envelope.receivedAt);
  if (!Number.isFinite(receivedAt)) {
    return unknownEvidence('email-routing-activity-absent');
  }
  const envelopeFrom = normalizeEnvelopeField(envelope.envelopeFrom);
  const envelopeTo = normalizeEnvelopeField(envelope.envelopeTo);
  const matches = lookup.records.filter((record) => {
    const observedAt = Date.parse(record.observedAt);
    return (
      record.eventId.length > 0 &&
      normalizeEnvelopeField(record.envelopeFrom) === envelopeFrom &&
      normalizeEnvelopeField(record.envelopeTo) === envelopeTo &&
      (envelope.messageId === null ||
        record.messageId === envelope.messageId) &&
      Number.isFinite(observedAt) &&
      Math.abs(observedAt - receivedAt) <= matchWindowMs
    );
  });
  if (matches.length === 0) {
    return unknownEvidence('email-routing-activity-absent');
  }
  if (matches.length > 1) {
    return unknownEvidence('email-routing-activity-ambiguous');
  }
  const match = matches[0];
  if (match === undefined) {
    return unknownEvidence('email-routing-activity-absent');
  }
  return {
    provenance: {
      source: 'email-routing-activity',
      sourceEventId: match.eventId,
      observedAt: match.observedAt,
    },
    senderAuthentication: match.senderAuthentication,
    spfAligned: match.spfAligned,
    dkimAligned: match.dkimAligned,
    reasonCode: 'email-routing-activity-matched',
  };
}

function normalizeEnvelopeField(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, '');
}

export function createOperatorUploadAuthenticationEvidence(
  observedAt: string,
): TrustedAuthenticationEvidence {
  if (!Number.isFinite(Date.parse(observedAt))) {
    throw new Error('Operator upload observation time must be RFC 3339.');
  }
  return {
    provenance: {
      source: 'operator-upload',
      sourceEventId: null,
      observedAt,
    },
    senderAuthentication: 'unknown',
    spfAligned: null,
    dkimAligned: null,
    reasonCode: 'operator-upload',
  };
}

function unknownEvidence(
  reasonCode: TrustedAuthenticationEvidence['reasonCode'],
): TrustedAuthenticationEvidence {
  return {
    provenance: null,
    senderAuthentication: 'unknown',
    spfAligned: null,
    dkimAligned: null,
    reasonCode,
  };
}
