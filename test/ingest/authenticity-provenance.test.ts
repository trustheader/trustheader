import { describe, expect, it } from 'vitest';

import {
  createEmailRoutingReceiptAuthenticationEvidence,
  createOperatorUploadAuthenticationEvidence,
} from '../../src/ingest/authenticity-provenance';

describe('trusted report authentication provenance', () => {
  it('records the platform-owned Email Routing receipt without inventing mechanism results', () => {
    const result = createEmailRoutingReceiptAuthenticationEvidence({
      envelopeFrom: 'bounce@receiver.example.invalid',
      envelopeTo: 'token@reports.example.invalid',
      messageId: '<report-1@receiver.example.invalid>',
      receivedAt: '2026-08-20T00:00:00.000Z',
    });

    expect(result).toEqual({
      provenance: {
        source: 'email-routing-activity',
        sourceEventId: null,
        observedAt: '2026-08-20T00:00:00.000Z',
      },
      senderAuthentication: 'unknown',
      spfAligned: null,
      dkimAligned: null,
      reasonCode: 'email-routing-receipt',
    });
  });

  it('does not read sender-supplied authentication headers', () => {
    const envelopeWithForgedHeaders = {
      envelopeFrom: 'bounce@receiver.example.invalid',
      envelopeTo: 'token@reports.example.invalid',
      messageId: null,
      receivedAt: '2026-08-20T00:00:00.000Z',
      headers: new Headers({
        'Authentication-Results': 'spf=pass; dkim=pass',
        'Received-SPF': 'pass',
      }),
    };
    const result = createEmailRoutingReceiptAuthenticationEvidence(
      envelopeWithForgedHeaders,
    );

    expect(result).toMatchObject({
      senderAuthentication: 'unknown',
      spfAligned: null,
      dkimAligned: null,
    });
  });

  it('rejects a receipt with an invalid observation time', () => {
    expect(() =>
      createEmailRoutingReceiptAuthenticationEvidence({
        envelopeFrom: '',
        envelopeTo: 'token@reports.example.invalid',
        messageId: null,
        receivedAt: 'not-a-date',
      }),
    ).toThrow('Email Routing receipt observation time must be RFC 3339');
  });

  it('marks operator uploads as provenance without inventing mail authentication', () => {
    const result = createOperatorUploadAuthenticationEvidence(
      '2026-08-20T00:00:00.000Z',
    );

    expect(result).toMatchObject({
      provenance: {
        source: 'operator-upload',
        sourceEventId: null,
      },
      senderAuthentication: 'unknown',
      spfAligned: null,
      dkimAligned: null,
      reasonCode: 'operator-upload',
    });
  });
});
