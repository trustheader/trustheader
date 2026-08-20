import { describe, expect, it } from 'vitest';

import {
  buildSenderInventory,
  resolveSenderOnboarding,
  type SenderOnboardingEntry,
} from '../../../src/features/sources/onboarding';

describe('new sender onboarding', () => {
  it('turns a detected platform sender into a concrete SPF authorisation instruction', () => {
    const entry: SenderOnboardingEntry = {
      sourceIp: '192.0.2.44',
      state: 'detected',
      firstSeen: '2026-08-01T00:00:00.000Z',
      lastSeen: '2026-08-18T00:00:00.000Z',
      messageCount: 12,
      authentication: { dkim: 'pass', spf: 'fail' },
      enrichment: {
        platformKey: 'example-sender',
        platformName: 'Example Sender',
      },
    };

    expect(
      resolveSenderOnboarding(entry, {
        kind: 'authorise',
        spfInclude: 'mail.example.invalid',
      }),
    ).toEqual({
      ...entry,
      state: 'resolved',
      resolution: 'authorised',
      classification: 'authorised-sender',
      dnsChange: {
        recordType: 'TXT',
        recordName: '@',
        instruction:
          'Add include:mail.example.invalid to the existing SPF record; do not replace other authorised mechanisms.',
      },
    });
  });
});

describe('sender inventory', () => {
  it('separates known-good sources and flags low-frequency uncertainty over its observation window', () => {
    expect(
      buildSenderInventory({
        domain: 'example.invalid',
        observedSince: '2026-05-20T00:00:00.000Z',
        observedUntil: '2026-08-18T00:00:00.000Z',
        sources: [
          {
            sourceIp: '192.0.2.10',
            classification: 'authorised-sender',
            authentication: 'pass',
            messageCount: 200,
            periodsObserved: 12,
          },
          {
            sourceIp: '192.0.2.11',
            classification: 'unknown',
            authentication: 'fail',
            messageCount: 1,
            periodsObserved: 1,
          },
        ],
      }),
    ).toMatchObject({
      domain: 'example.invalid',
      observationDays: 90,
      knownGood: [{ sourceIp: '192.0.2.10' }],
      unidentified: [{ sourceIp: '192.0.2.11' }],
      unauthenticated: [{ sourceIp: '192.0.2.11' }],
      lowFrequencyRisk: [{ sourceIp: '192.0.2.11' }],
      readiness: {
        suitableForEnforcement: false,
        basis:
          'Observed for 90 days; blocking cohorts: 1 unidentified source, 1 unauthenticated source, 1 low-frequency source.',
      },
    });
  });

  const establishedSource = {
    sourceIp: '192.0.2.10',
    classification: 'authorised-sender' as const,
    authentication: 'pass' as const,
    messageCount: 200,
    periodsObserved: 12,
  };

  it.each([
    {
      name: 'no observed sources',
      observedSince: '2026-07-19T00:00:00.000Z',
      sources: [],
    },
    {
      name: 'less than the 30-day minimum observation window',
      observedSince: '2026-07-20T00:00:00.000Z',
      sources: [establishedSource],
    },
  ])(
    'does not claim enforcement readiness with $name',
    ({ observedSince, sources }) => {
      const inventory = buildSenderInventory({
        domain: 'example.invalid',
        observedSince,
        observedUntil: '2026-08-18T00:00:00.000Z',
        sources,
      });

      expect(inventory.readiness.suitableForEnforcement).toBe(false);
      if (sources.length === 0) {
        expect(inventory.readiness.basis).toContain('empty inventory');
      } else {
        expect(inventory.readiness.basis).toContain(
          '30-day minimum observation window',
        );
      }
    },
  );

  it('allows readiness at the 30-day minimum when every observed source is established', () => {
    const inventory = buildSenderInventory({
      domain: 'example.invalid',
      observedSince: '2026-07-19T00:00:00.000Z',
      observedUntil: '2026-08-18T00:00:00.000Z',
      sources: [establishedSource],
    });

    expect(inventory.readiness.suitableForEnforcement).toBe(true);
  });
});
