import type { ReportAuthenticationProvenance } from '../shared/types';
import type { SenderAuthenticationResult } from './authenticity';

export interface InboundReportEnvelope {
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  readonly messageId: string | null;
  readonly receivedAt: string;
}

export interface TrustedAuthenticationEvidence {
  readonly provenance: ReportAuthenticationProvenance | null;
  readonly senderAuthentication: SenderAuthenticationResult;
  readonly spfAligned: boolean | null;
  readonly dkimAligned: boolean | null;
  readonly reasonCode:
    | 'email-routing-receipt'
    | 'email-routing-receipt-unavailable'
    | 'email-routing-activity-matched'
    | 'operator-upload';
}

/**
 * Record only what the Email Routing event proves at the Worker boundary.
 * The event supplies a platform-owned envelope, receipt time and size, but the
 * published ForwardableEmailMessage type has no authentication verdict or
 * platform event identifier. MIME headers are deliberately outside this type.
 */
export function createEmailRoutingReceiptAuthenticationEvidence(
  envelope: InboundReportEnvelope,
): TrustedAuthenticationEvidence {
  if (!Number.isFinite(Date.parse(envelope.receivedAt))) {
    throw new Error('Email Routing receipt observation time must be RFC 3339.');
  }
  return {
    provenance: {
      source: 'email-routing-activity',
      sourceEventId: null,
      observedAt: envelope.receivedAt,
    },
    senderAuthentication: 'unknown',
    spfAligned: null,
    dkimAligned: null,
    reasonCode: 'email-routing-receipt',
  };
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
