import { describe, expect, it, vi } from 'vitest';

import {
  AssessmentContextError,
  narrowAssessmentContext,
} from '../../src/assessment/context';
import type { Resolver } from '../../src/shared/resolver';

const resolver: Resolver = {
  query: vi.fn<Resolver['query']>(),
};

describe('internal assessment context narrowing', () => {
  it('preserves the frozen public unknown seam while validating runtime inputs', () => {
    const fetcher = vi.fn<typeof fetch>();
    const context = narrowAssessmentContext({
      domain: 'example.invalid',
      resolver,
      fetcher,
      now: 1_787_011_200_000,
      reportVolume: 12,
      intentionallyNonSending: false,
      dnssecExpiryWarningMs: 7 * 24 * 60 * 60 * 1000,
      certificateExpiryWarningMs: 30 * 24 * 60 * 60 * 1000,
      knownDkimSelectors: ['selector-a'],
      reportingDomain: 'reports.example.invalid',
    });

    expect(context).toMatchObject({
      domain: 'example.invalid',
      resolver,
      fetcher,
      now: 1_787_011_200_000,
      reportVolume: 12,
      intentionallyNonSending: false,
      knownDkimSelectors: ['selector-a'],
      reportingDomain: 'reports.example.invalid',
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.knownDkimSelectors)).toBe(true);
  });

  it.each([
    null,
    {},
    { domain: '', resolver },
    { domain: 'example.invalid', resolver: {} },
    { domain: 'example.invalid', resolver, reportVolume: -1 },
    { domain: 'example.invalid', resolver, now: Number.NaN },
    { domain: 'example.invalid', resolver, knownDkimSelectors: [''] },
  ])('rejects malformed runtime context %#', (value) => {
    expect(() => narrowAssessmentContext(value)).toThrow(
      AssessmentContextError,
    );
  });
});
