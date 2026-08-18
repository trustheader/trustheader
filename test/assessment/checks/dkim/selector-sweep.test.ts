import { describe, expect, it } from 'vitest';

import {
  DKIM_SELECTOR_CATALOGUE,
  default as selectorSweepCheck,
  expandDkimSelectorCatalogue,
  sweepDkimSelectors,
  type DkimSelectorCatalogueData,
} from '../../../../src/assessment/checks/dkim/selector-sweep';
import type { DnsResponse, Resolver } from '../../../../src/shared/resolver';

describe('DKIM selector catalogue', () => {
  it('ships a documented operator-attributed data file with a bounded default budget', () => {
    const candidates = expandDkimSelectorCatalogue(
      DKIM_SELECTOR_CATALOGUE,
      Date.UTC(2026, 7, 18),
    );

    expect(DKIM_SELECTOR_CATALOGUE.staticSelectors).toContainEqual(
      expect.objectContaining({
        selector: 'selector1',
        operator: 'Microsoft 365',
      }),
    );
    expect(candidates.length).toBeLessThanOrEqual(100);
    expect(DKIM_SELECTOR_CATALOGUE.coverage).toMatchObject({
      bestEffort: true,
      complete: false,
    });
  });

  it('expands attributed monthly rotations over the configured bounded window', () => {
    const catalogue: DkimSelectorCatalogueData = {
      version: 1,
      coverage: {
        bestEffort: true,
        complete: false,
        limitation: 'Selectors cannot be enumerated from DNS.',
        contributionGuide: 'docs/data-sources/dkim-selectors.md',
      },
      staticSelectors: [
        {
          selector: 'google',
          operator: 'Google Workspace',
          sourceUrl: 'https://support.google.com/a/answer/180504?hl=en',
        },
      ],
      rotationConventions: [
        {
          template: 'selector-{YYYYMM}',
          operator: 'Self-managed',
          sourceUrl: 'docs/data-sources/dkim-selectors.md',
          period: 'month',
          lookBehind: 1,
          lookAhead: 1,
        },
      ],
    };

    expect(
      expandDkimSelectorCatalogue(catalogue, Date.UTC(2026, 7, 18, 12, 0, 0)),
    ).toEqual([
      {
        selector: 'google',
        operator: 'Google Workspace',
        sourceUrl: 'https://support.google.com/a/answer/180504?hl=en',
        origin: 'curated',
      },
      {
        selector: 'selector-202607',
        operator: 'Self-managed',
        sourceUrl: 'docs/data-sources/dkim-selectors.md',
        origin: 'generated',
      },
      {
        selector: 'selector-202608',
        operator: 'Self-managed',
        sourceUrl: 'docs/data-sources/dkim-selectors.md',
        origin: 'generated',
      },
      {
        selector: 'selector-202609',
        operator: 'Self-managed',
        sourceUrl: 'docs/data-sources/dkim-selectors.md',
        origin: 'generated',
      },
    ]);
  });

  it('rejects a generated range larger than the catalogue ceiling', () => {
    const catalogue: DkimSelectorCatalogueData = {
      version: 1,
      coverage: {
        bestEffort: true,
        complete: false,
        limitation: 'Selectors cannot be enumerated from DNS.',
        contributionGuide: 'docs/data-sources/dkim-selectors.md',
      },
      staticSelectors: [],
      rotationConventions: [
        {
          template: '{YYYYMM}',
          operator: 'Self-managed',
          sourceUrl: 'docs/data-sources/dkim-selectors.md',
          period: 'month',
          lookBehind: 1_000,
          lookAhead: 0,
        },
      ],
    };

    expect(() =>
      expandDkimSelectorCatalogue(catalogue, Date.UTC(2026, 7, 18)),
    ).toThrow('rotation range');
  });
});

describe('DKIM selector sweep', () => {
  it('returns attributed hits with explicit best-effort incomplete metadata', async () => {
    const catalogue: DkimSelectorCatalogueData = {
      version: 1,
      coverage: {
        bestEffort: true,
        complete: false,
        limitation: 'Selectors cannot be enumerated from DNS.',
        contributionGuide: 'docs/data-sources/dkim-selectors.md',
      },
      staticSelectors: [
        {
          selector: 'google',
          operator: 'Google Workspace',
          sourceUrl: 'https://support.google.com/a/answer/180504?hl=en',
        },
        {
          selector: 'fm1',
          operator: 'Fastmail',
          sourceUrl:
            'https://www.fastmail.help/hc/en-us/articles/1500000280261-Manual-DNS-configuration',
        },
      ],
      rotationConventions: [],
    };
    const queries: string[] = [];
    const resolver: Resolver = {
      query(name): Promise<DnsResponse> {
        queries.push(name);
        return Promise.resolve(
          name.startsWith('google.')
            ? dnsResponse('v=DKIM1; p=ZmFrZQ==')
            : dnsResponse(),
        );
      },
    };

    const result = await sweepDkimSelectors('Example.Invalid.', resolver, {
      atEpochMs: Date.UTC(2026, 7, 18),
      catalogue,
    });

    expect(result.metadata).toEqual({
      method: 'selector-catalogue',
      bestEffort: true,
      complete: false,
      limitation: 'Selectors cannot be enumerated from DNS.',
      contributionGuide: 'docs/data-sources/dkim-selectors.md',
      candidateCount: 2,
      generatedAt: Date.UTC(2026, 7, 18),
    });
    expect(result.hits).toEqual([
      {
        selector: 'google',
        operator: 'Google Workspace',
        sourceUrl: 'https://support.google.com/a/answer/180504?hl=en',
        origin: 'curated',
        dnsName: 'google._domainkey.example.invalid',
        dkimRecordCount: 1,
      },
    ]);
    expect(result.failures).toEqual([]);
    expect(queries).toEqual([
      'google._domainkey.example.invalid',
      'fm1._domainkey.example.invalid',
    ]);
  });

  it('runs as an explicitly incomplete fallback when report history has no selectors', async () => {
    const resolver: Resolver = {
      query(name): Promise<DnsResponse> {
        return Promise.resolve(
          name.startsWith('google.')
            ? dnsResponse('v=DKIM1; p=ZmFrZQ==')
            : dnsResponse(),
        );
      },
    };

    const finding = await selectorSweepCheck.check.run({
      domain: 'example.invalid',
      resolver,
      knownDkimSelectors: [],
      now: Date.UTC(2026, 7, 18),
    });

    expect(finding).toMatchObject({
      checkId: 'dkim-selector-catalogue',
      status: 'info',
      expected: 'Best-effort discovery only; the inventory is incomplete',
    });
    expect(finding.observed).toContain('google (Google Workspace)');
    expect(finding.detail).toContain('cannot be enumerated from DNS');
  });

  it('does not interpret resolver failures as selector misses', async () => {
    const catalogue: DkimSelectorCatalogueData = {
      version: 1,
      coverage: DKIM_SELECTOR_CATALOGUE.coverage,
      staticSelectors: [
        {
          selector: 'google',
          operator: 'Google Workspace',
          sourceUrl: 'https://support.google.com/a/answer/180504?hl=en',
        },
      ],
      rotationConventions: [],
    };
    const resolver: Resolver = {
      query(): Promise<DnsResponse> {
        return Promise.reject(new Error('resolver unavailable'));
      },
    };

    await expect(
      sweepDkimSelectors('example.invalid', resolver, { catalogue }),
    ).resolves.toMatchObject({
      hits: [],
      failures: [
        {
          selector: 'google',
          reason: 'dns-error',
        },
      ],
    });
  });

  it('does not count an unrelated TXT value as a selector hit', async () => {
    const catalogue: DkimSelectorCatalogueData = {
      version: 1,
      coverage: DKIM_SELECTOR_CATALOGUE.coverage,
      staticSelectors: [
        {
          selector: 'google',
          operator: 'Google Workspace',
          sourceUrl: 'https://support.google.com/a/answer/180504?hl=en',
        },
      ],
      rotationConventions: [],
    };
    const resolver: Resolver = {
      query(): Promise<DnsResponse> {
        return Promise.resolve(dnsResponse('unrelated=value'));
      },
    };

    await expect(
      sweepDkimSelectors('example.invalid', resolver, { catalogue }),
    ).resolves.toMatchObject({ hits: [] });
  });

  it('does not run the fallback when stored selector observations exist', async () => {
    const resolver: Resolver = {
      query(): Promise<DnsResponse> {
        return Promise.reject(new Error('the fallback must not query DNS'));
      },
    };

    await expect(
      selectorSweepCheck.check.run({
        domain: 'example.invalid',
        resolver,
        dkimSelectorObservations: [
          {
            domain: 'example.invalid',
            selector: 'observed',
            sourceIp: '192.0.2.1',
            firstSeen: 1,
            lastSeen: 2,
          },
        ],
      }),
    ).resolves.toMatchObject({
      status: 'skipped',
      observed: '1 report-observed selectors',
    });
  });

  it('reports malformed observation history as an error before context narrowing', async () => {
    const finding = await selectorSweepCheck.check.run({
      domain: 'example.invalid',
      resolver: { query: () => Promise.resolve(dnsResponse()) },
      dkimSelectorObservations: [
        {
          domain: 'example.invalid',
          selector: 'broken-window',
          sourceIp: '192.0.2.1',
          firstSeen: 2,
          lastSeen: 1,
        },
      ],
    });

    expect(finding).toMatchObject({
      status: 'error',
      observed: 'Invalid selector observation input',
    });
  });
});

function dnsResponse(...records: string[]): DnsResponse {
  return {
    transport: 'json',
    resolver: 'primary',
    message: {
      Status: 0,
      Answer: records.map((data) => ({
        name: 'selector._domainkey.example.invalid.',
        type: 16,
        TTL: 300,
        data: `"${data}"`,
      })),
    },
  };
}
