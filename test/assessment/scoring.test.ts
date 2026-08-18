import { describe, expect, it } from 'vitest';

import {
  scoreFindings,
  type WeightedFinding,
} from '../../src/assessment/scoring';
import type { Finding } from '../../src/shared/types';

function finding(checkId: string, status: Finding['status']): Finding {
  return {
    checkId,
    status,
    observed: null,
    expected: null,
    detail: null,
  };
}

describe('assessment scoring', () => {
  it('weights outcomes by severity and exposes the full derivation', () => {
    const result = scoreFindings([
      { finding: finding('dkim-key', 'warn'), severity: 'warn' },
      { finding: finding('dmarc-policy', 'pass'), severity: 'critical' },
      { finding: finding('spf-record', 'fail'), severity: 'info' },
      { finding: finding('mx-note', 'info'), severity: 'info' },
      { finding: finding('dnssec-chain', 'error'), severity: 'critical' },
    ]);

    expect(result).toEqual({
      score: 50,
      grade: 'F',
      earnedWeight: 13.5,
      availableWeight: 27,
      components: [
        {
          checkId: 'dkim-key',
          status: 'warn',
          severity: 'warn',
          weight: 5,
          credit: 0.5,
          earnedWeight: 2.5,
          included: true,
        },
        {
          checkId: 'dmarc-policy',
          status: 'pass',
          severity: 'critical',
          weight: 10,
          credit: 1,
          earnedWeight: 10,
          included: true,
        },
        {
          checkId: 'dnssec-chain',
          status: 'error',
          severity: 'critical',
          weight: 10,
          credit: 0,
          earnedWeight: 0,
          included: true,
        },
        {
          checkId: 'mx-note',
          status: 'info',
          severity: 'info',
          weight: 1,
          credit: 1,
          earnedWeight: 1,
          included: true,
        },
        {
          checkId: 'spf-record',
          status: 'fail',
          severity: 'info',
          weight: 1,
          credit: 0,
          earnedWeight: 0,
          included: true,
        },
      ],
    });
  });

  it('excludes skipped checks from both the numerator and denominator', () => {
    const withoutSkipped: WeightedFinding[] = [
      { finding: finding('dmarc-policy', 'pass'), severity: 'critical' },
      { finding: finding('spf-record', 'warn'), severity: 'warn' },
    ];
    const withSkipped: WeightedFinding[] = [
      ...withoutSkipped,
      { finding: finding('dnssec-chain', 'skipped'), severity: 'critical' },
    ];

    expect(scoreFindings(withSkipped)).toMatchObject({
      score: scoreFindings(withoutSkipped).score,
      earnedWeight: scoreFindings(withoutSkipped).earnedWeight,
      availableWeight: scoreFindings(withoutSkipped).availableWeight,
    });
    expect(scoreFindings(withSkipped).components).toContainEqual({
      checkId: 'dnssec-chain',
      status: 'skipped',
      severity: 'critical',
      weight: 10,
      credit: 0,
      earnedWeight: 0,
      included: false,
    });
  });

  it('returns no score or grade when every check is skipped', () => {
    expect(
      scoreFindings([
        { finding: finding('dnssec-chain', 'skipped'), severity: 'critical' },
      ]),
    ).toMatchObject({
      score: null,
      grade: null,
      earnedWeight: 0,
      availableWeight: 0,
    });
  });

  it('is deterministic for identical findings in a different input order', () => {
    const findings: WeightedFinding[] = [
      { finding: finding('spf-record', 'fail'), severity: 'warn' },
      { finding: finding('dmarc-policy', 'pass'), severity: 'critical' },
    ];

    expect(scoreFindings(findings)).toEqual(
      scoreFindings([...findings].reverse()),
    );
  });
});
