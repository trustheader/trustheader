import { describe, expect, it } from 'vitest';

import {
  normalizeMonitoredDomain,
  reportAddressFor,
  requiredRecordsFor,
  requiresExternalAuthorization,
  summarizeVerification,
  verifyRecord,
} from '../../src/domains/records';

const TOKEN = 'a'.repeat(48);
const REPORTING = 'reports.example.invalid';

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no item at index ${String(index)}`);
  return item;
}

describe('monitored domain normalisation', () => {
  it('lowercases and strips a trailing dot', () => {
    expect(normalizeMonitoredDomain(' Example.Invalid. ')).toBe(
      'example.invalid',
    );
  });

  it.each(['', 'nodot', '-bad.invalid', 'a'.repeat(64) + '.invalid'])(
    'rejects %j',
    (value) => {
      expect(normalizeMonitoredDomain(value)).toBeNull();
    },
  );
});

describe('external authorization requirement', () => {
  it('is not required when the reporting domain sits beneath the monitored domain', () => {
    expect(
      requiresExternalAuthorization(
        'example.invalid',
        'reports.example.invalid',
      ),
    ).toBe(false);
  });

  it('is not required when they are the same domain', () => {
    expect(
      requiresExternalAuthorization('reports.example.invalid', REPORTING),
    ).toBe(false);
  });

  it('is required for an unrelated domain', () => {
    expect(requiresExternalAuthorization('other.invalid', REPORTING)).toBe(
      true,
    );
  });

  it('is required for a lookalike suffix that is not a label boundary', () => {
    expect(
      requiresExternalAuthorization('ample.invalid', 'reports.example.invalid'),
    ).toBe(true);
  });
});

describe('required records', () => {
  it('emits only the policy record for an internal reporting domain', () => {
    const records = requiredRecordsFor(
      'example.invalid',
      'central',
      TOKEN,
      REPORTING,
    );
    expect(records).toHaveLength(1);
    expect(nth(records, 0)).toMatchObject({
      kind: 'dmarc-policy',
      name: '_dmarc.example.invalid',
      type: 'TXT',
      publishedBy: 'customer',
      value: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
    });
  });

  it('adds a platform-published authorization record for an external domain', () => {
    const records = requiredRecordsFor(
      'other.invalid',
      'central',
      TOKEN,
      REPORTING,
    );
    expect(records).toHaveLength(2);
    expect(nth(records, 1)).toMatchObject({
      kind: 'external-authorization',
      name: `other.invalid._report._dmarc.${REPORTING}`,
      value: 'v=DMARC1;',
      publishedBy: 'platform',
    });
  });

  it('never requires an authorization record in per-zone mode', () => {
    const records = requiredRecordsFor(
      'other.invalid',
      'per-zone',
      TOKEN,
      REPORTING,
    );
    expect(records).toHaveLength(1);
    expect(
      reportAddressFor('other.invalid', 'per-zone', TOKEN, REPORTING),
    ).toBe('dmarc@other.invalid');
  });
});

describe('record verification', () => {
  const required = requiredRecordsFor(
    'other.invalid',
    'central',
    TOKEN,
    REPORTING,
  );
  const policy = nth(required, 0);
  const authorization = nth(required, 1);

  it('reports a published policy record when the rua names the expected address', () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [`v=DMARC1; p=quarantine; rua=mailto:${TOKEN}@${REPORTING}`],
      unresolved: false,
    });
    expect(result.status).toBe('published');
    expect(result.detail).toBeNull();
  });

  it('accepts the expected address alongside another rua destination', () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [
        `v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid,mailto:${TOKEN}@${REPORTING}`,
      ],
      unresolved: false,
    });
    expect(result.status).toBe('published');
  });

  it('reports a mismatch, not a pass, when a DMARC record omits the address', () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: ['v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid'],
      unresolved: false,
    });
    expect(result.status).toBe('mismatch');
    expect(result.detail).toContain('rua');
  });

  it('reports missing when the name holds no DMARC record', () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [],
      unresolved: false,
    });
    expect(result.status).toBe('missing');
  });

  it('reports unverifiable rather than missing when the lookup did not complete', () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [],
      unresolved: true,
    });
    expect(result.status).toBe('unverifiable');
  });

  it('ignores an obsolete report-size suffix when comparing the rua', () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}!10m`],
      unresolved: false,
    });
    expect(result.status).toBe('published');
  });

  it('accepts a bare v=DMARC1 authorization record', () => {
    const result = verifyRecord(authorization, {
      name: authorization.name,
      records: ['v=DMARC1;'],
      unresolved: false,
    });
    expect(result.status).toBe('published');
  });
});

describe('verification summary', () => {
  const required = requiredRecordsFor(
    'other.invalid',
    'central',
    TOKEN,
    REPORTING,
  );
  const at = '2026-08-18T00:00:00.000Z';

  it('is verified only when every record is published', () => {
    const summary = summarizeVerification(
      required,
      required.map((record) => ({
        kind: record.kind,
        name: record.name,
        expected: record.value,
        observed: [record.value],
        status: 'published' as const,
        detail: null,
      })),
      at,
    );
    expect(summary.status).toBe('verified');
    expect(summary.missingRecords).toHaveLength(0);
  });

  it('names the exact absent record when one is missing', () => {
    const summary = summarizeVerification(
      required,
      [
        {
          kind: 'dmarc-policy' as const,
          name: nth(required, 0).name,
          expected: nth(required, 0).value,
          observed: [],
          status: 'missing' as const,
          detail: 'absent',
        },
        {
          kind: 'external-authorization' as const,
          name: nth(required, 1).name,
          expected: nth(required, 1).value,
          observed: ['v=DMARC1;'],
          status: 'published' as const,
          detail: null,
        },
      ],
      at,
    );
    expect(summary.status).toBe('incomplete');
    expect(summary.missingRecords).toHaveLength(1);
    expect(nth(summary.missingRecords, 0).name).toBe(nth(required, 0).name);
  });

  it('never lists an unverifiable record as one still to publish', () => {
    const summary = summarizeVerification(
      required,
      required.map((record) => ({
        kind: record.kind,
        name: record.name,
        expected: record.value,
        observed: [],
        status: 'unverifiable' as const,
        detail: 'lookup failed',
      })),
      at,
    );
    expect(summary.missingRecords).toEqual([]);
  });

  it('lists a mismatched record as one still to publish', () => {
    const summary = summarizeVerification(
      required,
      [
        {
          kind: 'dmarc-policy' as const,
          name: nth(required, 0).name,
          expected: nth(required, 0).value,
          observed: ['v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid'],
          status: 'mismatch' as const,
          detail: 'wrong rua',
        },
        {
          kind: 'external-authorization' as const,
          name: nth(required, 1).name,
          expected: nth(required, 1).value,
          observed: ['v=DMARC1;'],
          status: 'published' as const,
          detail: null,
        },
      ],
      at,
    );
    expect(summary.missingRecords.map((item) => item.name)).toEqual([
      nth(required, 0).name,
    ]);
  });

  it('is unverifiable, not incomplete, when nothing failed but a lookup did not complete', () => {
    const summary = summarizeVerification(
      required,
      required.map((record) => ({
        kind: record.kind,
        name: record.name,
        expected: record.value,
        observed: [],
        status: 'unverifiable' as const,
        detail: 'lookup failed',
      })),
      at,
    );
    expect(summary.status).toBe('unverifiable');
  });
});
