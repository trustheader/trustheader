import { describe, expect, it } from 'vitest';

import { projectSelectorSnapshotEvidence } from '../../../src/features/assessments/selector-health';
import { createAssessmentFeatureRepository } from '../../../src/features/assessments/repository';

describe('selector snapshot evidence', () => {
  it('never reduces multiple TXT RRs and keeps key fields unknown', () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot('mail', '2026-08-18T00:00:00.000Z', 'present', [
        'v=DKIM1; p=',
        'v=DKIM1; p=QUJD',
      ]),
    ]);

    expect(selector).toMatchObject({
      state: 'ambiguous',
      answerCount: 2,
      keyType: null,
      keyBits: null,
      isRevoked: null,
      isTestMode: null,
      flags: [],
    });
  });

  it('concatenates character strings within one TXT RR before parsing', () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot('mail', '2026-08-18T00:00:00.000Z', 'present', [
        '"v=DKIM1; k=rsa; p=MAkCAQM" "CAQE=; t=y"',
      ]),
    ]);

    expect(selector).toMatchObject({
      state: 'present',
      answerCount: 1,
      keyType: 'rsa',
      keyBits: null,
      isRevoked: false,
      isTestMode: true,
      flags: ['y'],
    });
  });

  it('keeps unresolved distinct from absent and skips it for rotation', () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot('mail', '2026-08-16T00:00:00.000Z', 'present', ['p=QUJD']),
      snapshot('mail', '2026-08-17T00:00:00.000Z', 'unresolved', []),
      snapshot('mail', '2026-08-18T00:00:00.000Z', 'present', ['p=REVG']),
      snapshot('mail', '2026-08-19T00:00:00.000Z', 'unresolved', []),
    ]);

    expect(selector).toMatchObject({
      state: 'unresolved',
      answerCount: 0,
      firstObservedAt: '2026-08-16T00:00:00.000Z',
      lastChangedAt: '2026-08-18T00:00:00.000Z',
    });
  });

  it('orders histories by parsed timestamps and starts at the first present material snapshot', () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot('mail', '2026-08-17T23:30:00.000Z', 'absent', []),
      snapshot('mail', '2026-08-18T00:00:00.000+01:00', 'present', ['p=QUJD']),
    ]);

    expect(selector).toMatchObject({
      state: 'absent',
      firstObservedAt: '2026-08-18T00:00:00.000+01:00',
    });
  });

  it('does not call ed25519 or an unparseable key weak', () => {
    const evidence = projectSelectorSnapshotEvidence([
      snapshot('ed', '2026-08-18T00:00:00.000Z', 'present', [
        'k=ed25519; p=not-base64',
      ]),
      snapshot('broken', '2026-08-18T00:00:00.000Z', 'present', [
        'k=rsa; p=not-base64',
      ]),
    ]);

    expect(evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ selector: 'ed', keyBits: null }),
        expect.objectContaining({ selector: 'broken', keyBits: null }),
      ]),
    );
  });

  it('retains only the strongest recorded provenance claim', () => {
    const [selector] = projectSelectorSnapshotEvidence(
      [snapshot('mail', '2026-08-18T00:00:00.000Z', 'absent', [])],
      [
        { selector: 'mail', discoveredBy: 'catalogue' },
        { selector: 'mail', discoveredBy: 'operator' },
        { selector: 'mail', discoveredBy: 'observed-in-report' },
      ],
    );

    expect(selector?.discoveredBy).toBe('observed-in-report');
  });
});

describe('selector snapshot storage reads', () => {
  it('groups one ordered TXT RRset per snapshot and scopes provenance to its tenant', async () => {
    const captures: { sql: string; bindings: unknown[] }[] = [];
    const repository = createAssessmentFeatureRepository(
      {
        listAssessmentRuns: () => Promise.resolve([]),
        findAssessmentRun: () => Promise.resolve(null),
      },
      fakeDatabase(
        [
          {
            tenant_id: 'tenant-a',
            snapshot_id: 'snapshot-1',
            observed_at: '2026-08-18T00:00:00.000Z',
            selector_key: 'mail',
            state: 'present',
            answer_index: 0,
            value: 'p=QUJD',
          },
          {
            tenant_id: 'tenant-a',
            snapshot_id: 'snapshot-1',
            observed_at: '2026-08-18T00:00:00.000Z',
            selector_key: 'mail',
            state: 'present',
            answer_index: 1,
            value: 'p=REVG',
          },
        ],
        [
          {
            tenant_id: 'tenant-a',
            selector: 'mail',
            discovered_by: 'operator',
          },
        ],
        captures,
      ),
    );

    await expect(
      repository.listSelectorSnapshotHistory?.('tenant-a', 'Example.Invalid.'),
    ).resolves.toEqual([
      {
        selector: 'mail',
        observedAt: '2026-08-18T00:00:00.000Z',
        state: 'present',
        answers: ['p=QUJD', 'p=REVG'],
      },
    ]);
    await expect(
      repository.listSelectorDiscoveryClaims?.('tenant-a', 'Example.Invalid.'),
    ).resolves.toEqual([{ selector: 'mail', discoveredBy: 'operator' }]);
    expect(captures[0]?.bindings).toEqual(['tenant-a', 'example.invalid', 12]);
    expect(captures[0]?.sql).toContain('ORDER BY lower(record.selector_key)');
    expect(captures[0]?.sql).toContain('ROW_NUMBER() OVER');
    expect(captures[1]?.bindings).toEqual(['tenant-a', 'example.invalid']);
    expect(captures[1]?.sql).toContain('FROM dkim_selector_provenance');
  });
});

function snapshot(
  selector: string,
  observedAt: string,
  state: 'present' | 'absent' | 'unresolved',
  answers: readonly string[],
) {
  return { selector, observedAt, state, answers } as const;
}

function fakeDatabase(
  snapshots: readonly Record<string, unknown>[],
  claims: readonly Record<string, unknown>[],
  captures: { sql: string; bindings: unknown[] }[],
) {
  let request = 0;
  return {
    prepare(sql: string) {
      return {
        bind(...bindings: unknown[]) {
          captures.push({ sql, bindings });
          const results = request === 0 ? snapshots : claims;
          request += 1;
          return { all: () => Promise.resolve({ results }) };
        },
      };
    },
  } as never;
}
