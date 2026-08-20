import { describe, expect, it } from 'vitest';

import {
  createOperatorUploadAuthenticationEvidence,
  resolveTrustedAuthenticationEvidence,
} from '../../src/ingest/authenticity-provenance';

describe('trusted report authentication provenance', () => {
  it('accepts exactly one platform activity match in the bounded window', () => {
    const result = resolveTrustedAuthenticationEvidence(
      {
        envelopeFrom: 'bounce@receiver.example.invalid',
        envelopeTo: 'token@reports.example.invalid',
        messageId: '<report-1@receiver.example.invalid>',
        receivedAt: '2026-08-20T00:00:00.000Z',
      },
      {
        status: 'available',
        records: [
          {
            eventId: 'activity-1',
            envelopeFrom: 'bounce@receiver.example.invalid',
            envelopeTo: 'token@reports.example.invalid',
            messageId: '<report-1@receiver.example.invalid>',
            observedAt: '2026-08-20T00:00:30.000Z',
            senderAuthentication: 'pass',
            spfAligned: true,
            dkimAligned: null,
          },
        ],
      },
      60_000,
    );

    expect(result).toEqual({
      provenance: {
        source: 'email-routing-activity',
        sourceEventId: 'activity-1',
        observedAt: '2026-08-20T00:00:30.000Z',
      },
      senderAuthentication: 'pass',
      spfAligned: true,
      dkimAligned: null,
      reasonCode: 'email-routing-activity-matched',
    });
  });

  it('matches normalized envelope fields without weakening the exact identity', () => {
    const result = resolveTrustedAuthenticationEvidence(
      {
        envelopeFrom: ' Bounce@Receiver.Example.Invalid. ',
        envelopeTo: ' TOKEN@Reports.Example.Invalid. ',
        messageId: null,
        receivedAt: '2026-08-20T00:00:00.000Z',
      },
      {
        status: 'available',
        records: [
          {
            eventId: 'activity-normalized',
            envelopeFrom: 'bounce@receiver.example.invalid',
            envelopeTo: 'token@reports.example.invalid',
            messageId: null,
            observedAt: '2026-08-20T00:00:30.000Z',
            senderAuthentication: 'unknown',
            spfAligned: null,
            dkimAligned: null,
          },
        ],
      },
      60_000,
    );

    expect(result).toMatchObject({
      reasonCode: 'email-routing-activity-matched',
      senderAuthentication: 'unknown',
    });
  });

  it('does not trust a sender-supplied authentication header', () => {
    const envelopeWithForgedHeader = {
      envelopeFrom: 'bounce@receiver.example.invalid',
      envelopeTo: 'token@reports.example.invalid',
      messageId: null,
      receivedAt: '2026-08-20T00:00:00.000Z',
      headers: { 'Authentication-Results': 'spf=pass; dkim=pass' },
    };
    const result = resolveTrustedAuthenticationEvidence(
      envelopeWithForgedHeader,
      { status: 'available', records: [] },
      60_000,
    );

    expect(result).toMatchObject({
      provenance: null,
      senderAuthentication: 'unknown',
      spfAligned: null,
      dkimAligned: null,
      reasonCode: 'email-routing-activity-absent',
    });
  });

  it('rejects multiple matching activity records as ambiguous', () => {
    const envelope = {
      envelopeFrom: 'bounce@receiver.example.invalid',
      envelopeTo: 'token@reports.example.invalid',
      messageId: null,
      receivedAt: '2026-08-20T00:00:00.000Z',
    };
    const activity = {
      eventId: 'activity-1',
      envelopeFrom: envelope.envelopeFrom,
      envelopeTo: envelope.envelopeTo,
      messageId: null,
      observedAt: envelope.receivedAt,
      senderAuthentication: 'pass' as const,
      spfAligned: true,
      dkimAligned: null,
    };

    const result = resolveTrustedAuthenticationEvidence(
      envelope,
      {
        status: 'available',
        records: [activity, { ...activity, eventId: 'activity-2' }],
      },
      60_000,
    );

    expect(result.reasonCode).toBe('email-routing-activity-ambiguous');
    expect(result.senderAuthentication).toBe('unknown');
  });

  it('rejects an otherwise matching activity record outside the time window', () => {
    const envelope = {
      envelopeFrom: 'bounce@receiver.example.invalid',
      envelopeTo: 'token@reports.example.invalid',
      messageId: null,
      receivedAt: '2026-08-20T00:00:00.000Z',
    };
    const result = resolveTrustedAuthenticationEvidence(
      envelope,
      {
        status: 'available',
        records: [
          {
            eventId: 'activity-outside-window',
            envelopeFrom: envelope.envelopeFrom,
            envelopeTo: envelope.envelopeTo,
            messageId: null,
            observedAt: '2026-08-20T00:01:00.001Z',
            senderAuthentication: 'pass',
            spfAligned: true,
            dkimAligned: true,
          },
        ],
      },
      60_000,
    );

    expect(result.reasonCode).toBe('email-routing-activity-absent');
    expect(result.provenance).toBeNull();
  });

  it('keeps authentication unknown when platform activity is unavailable', () => {
    const result = resolveTrustedAuthenticationEvidence(
      {
        envelopeFrom: 'bounce@receiver.example.invalid',
        envelopeTo: 'token@reports.example.invalid',
        messageId: null,
        receivedAt: '2026-08-20T00:00:00.000Z',
      },
      { status: 'unavailable' },
      60_000,
    );

    expect(result.reasonCode).toBe('email-routing-activity-unavailable');
    expect(result.senderAuthentication).toBe('unknown');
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
