import { describe, expect, it } from 'vitest';

import { requiredRecordsFor } from '../../src/domains/records';
import type { DomainDnsSnapshot } from '../../src/domains/snapshot';
import { domainHealthFromSnapshot } from '../../src/domains/verification';

const REPORTING_DOMAIN = 'reports.example.invalid';
const REPORT_TOKEN = 'a'.repeat(48);

const required = requiredRecordsFor(
  'policy.example.invalid',
  'central',
  REPORT_TOKEN,
  REPORTING_DOMAIN,
);

function snapshot(
  external: DomainDnsSnapshot['records'][number],
): DomainDnsSnapshot {
  const policy = required[0];
  if (policy === undefined) throw new Error('policy record fixture missing');

  return {
    id: 'snapshot-1',
    tenantId: 'tenant-a',
    domain: 'policy.example.invalid',
    observedAt: '2026-08-20T00:00:00.000Z',
    trigger: 'scheduled',
    records: [
      {
        recordKind: 'dmarc',
        lookupName: policy.name,
        recordType: 'TXT',
        selectorKey: '',
        answerIndex: 0,
        state: 'present',
        value: `"${policy.value}"`,
        preference: null,
        errorCode: null,
      },
      external,
    ],
  };
}

describe('persisted domain health projection', () => {
  it('marks external authorisation as not required when routing stays in the domain namespace', () => {
    const perZoneRequired = requiredRecordsFor(
      'policy.example.invalid',
      'per-zone',
      REPORT_TOKEN,
      REPORTING_DOMAIN,
    );
    const policy = perZoneRequired[0];
    if (policy === undefined) throw new Error('policy record fixture missing');

    const health = domainHealthFromSnapshot(
      perZoneRequired,
      {
        id: 'snapshot-1',
        tenantId: 'tenant-a',
        domain: 'policy.example.invalid',
        observedAt: '2026-08-20T00:00:00.000Z',
        trigger: 'scheduled',
        records: [
          {
            recordKind: 'dmarc',
            lookupName: policy.name,
            recordType: 'TXT',
            selectorKey: '',
            answerIndex: 0,
            state: 'present',
            value: `"${policy.value}"`,
            preference: null,
            errorCode: null,
          },
        ],
      },
      new Date('2026-08-20T12:00:00.000Z'),
    );

    expect(health?.externalAuthorization).toEqual({
      required: false,
      status: 'not-required',
    });
  });

  it('exposes a missing required external authorisation separately from aggregate health', () => {
    const authorization = required[1];
    if (authorization === undefined) {
      throw new Error('external authorisation fixture missing');
    }

    const health = domainHealthFromSnapshot(
      required,
      snapshot({
        recordKind: 'external-authorization',
        lookupName: authorization.name,
        recordType: 'TXT',
        selectorKey: '',
        answerIndex: 0,
        state: 'absent',
        value: null,
        preference: null,
        errorCode: null,
      }),
      new Date('2026-08-20T12:00:00.000Z'),
    );

    expect(health?.externalAuthorization).toEqual({
      required: true,
      status: 'missing',
    });
    expect(health?.actionNeededCount).toBe(1);
  });

  it('classifies a definitive wrong external authorisation value as a mismatch', () => {
    const authorization = required[1];
    if (authorization === undefined) {
      throw new Error('external authorisation fixture missing');
    }

    const health = domainHealthFromSnapshot(
      required,
      snapshot({
        recordKind: 'external-authorization',
        lookupName: authorization.name,
        recordType: 'TXT',
        selectorKey: '',
        answerIndex: 0,
        state: 'present',
        value: '"v=spf1 -all"',
        preference: null,
        errorCode: null,
      }),
      new Date('2026-08-20T12:00:00.000Z'),
    );

    expect(health?.externalAuthorization).toEqual({
      required: true,
      status: 'mismatch',
    });
    expect(health?.actionNeededCount).toBe(1);
  });

  it('keeps an unresolved external authorisation out of action-needed counts', () => {
    const authorization = required[1];
    if (authorization === undefined) {
      throw new Error('external authorisation fixture missing');
    }

    const health = domainHealthFromSnapshot(
      required,
      snapshot({
        recordKind: 'external-authorization',
        lookupName: authorization.name,
        recordType: 'TXT',
        selectorKey: '',
        answerIndex: 0,
        state: 'unresolved',
        value: null,
        preference: null,
        errorCode: 'dns-error',
      }),
      new Date('2026-08-20T12:00:00.000Z'),
    );

    expect(health?.externalAuthorization).toEqual({
      required: true,
      status: 'unverifiable',
    });
    expect(health?.actionNeededCount).toBe(0);
    expect(health?.uncheckedCount).toBe(1);
  });
});
