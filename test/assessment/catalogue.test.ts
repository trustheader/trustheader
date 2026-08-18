import { describe, expect, it } from 'vitest';
import {
  CheckCatalogueValidationError,
  createCheckCatalogue,
  renderCheckCatalogueMarkdown,
  type CheckCatalogueEntry,
} from '../../src/assessment/catalogue';
import { assessmentRegistry } from '../../src/assessment';
import {
  createCheckRegistry,
  defineCheck,
} from '../../src/assessment/registry';

describe('check catalogue generation', () => {
  it('contains one documented entry for every live registered check', () => {
    const catalogue = createCheckCatalogue(assessmentRegistry);
    const expectedIds = assessmentRegistry.checks
      .map(({ id }) => id)
      .sort((left, right) => left.localeCompare(right));

    expect(catalogue.map(({ id }) => id)).toEqual(expectedIds);
    expect(catalogue).toHaveLength(assessmentRegistry.checks.length);
    for (const entry of catalogue) {
      expect(entry).toMatchObject<Partial<CheckCatalogueEntry>>({
        whatItInspects: entry.title,
        severityJustification: entry.rationale,
      });
      expect(entry.title.trim()).not.toBe('');
      expect(entry.rationale.trim()).not.toBe('');
      expect(entry.remediation.trim()).not.toBe('');
    }
  });

  it('rejects a registered check whose user-facing documentation is incomplete', () => {
    const registry = createCheckRegistry({
      undocumented: {
        default: defineCheck({
          id: 'spf-record',
          category: 'spf',
          severity: 'warn',
          title: 'SPF record',
          rationale: '',
          remediation: '',
          run: () =>
            Promise.resolve({
              checkId: 'spf-record',
              status: 'pass',
              observed: null,
              expected: null,
              detail: null,
            }),
        }),
      },
    });

    expect(() => createCheckCatalogue(registry)).toThrow(
      CheckCatalogueValidationError,
    );
    expect(() => createCheckCatalogue(registry)).toThrow(
      'spf-record has no rationale. spf-record has no remediation.',
    );
  });

  it('renders deterministic user-facing documentation from registry metadata', () => {
    const first = catalogueRegistry(['dmarc', 'spf']);
    const second = catalogueRegistry(['spf', 'dmarc']);

    const rendered = renderCheckCatalogueMarkdown(first);

    expect(rendered).toBe(renderCheckCatalogueMarkdown(second));
    expect(rendered.indexOf('`dmarc-policy`')).toBeLessThan(
      rendered.indexOf('`spf-record`'),
    );
    expect(rendered).toContain('### What it inspects\nDMARC policy');
    expect(rendered).toContain(
      '### Why it matters and severity justification\nA DMARC policy prevents domain impersonation.',
    );
    expect(rendered).toContain(
      '### Remediation\nPublish exactly one valid DMARC policy record.',
    );
    expect(rendered).toContain('- Prerequisites: `dmarc-policy`');
  });
});

function catalogueRegistry(order: readonly ('dmarc' | 'spf')[]) {
  const modules = {
    dmarc: {
      default: defineCheck({
        id: 'dmarc-policy',
        category: 'dmarc',
        severity: 'critical',
        title: 'DMARC policy',
        rationale: 'A DMARC policy prevents domain impersonation.',
        remediation: 'Publish exactly one valid DMARC policy record.',
        run: () =>
          Promise.resolve({
            checkId: 'dmarc-policy',
            status: 'pass' as const,
            observed: null,
            expected: null,
            detail: null,
          }),
      }),
    },
    spf: {
      default: defineCheck(
        {
          id: 'spf-record',
          category: 'spf',
          severity: 'warn',
          title: 'SPF record',
          rationale: 'SPF constrains sending infrastructure.',
          remediation: 'Publish exactly one valid SPF record.',
          run: () =>
            Promise.resolve({
              checkId: 'spf-record',
              status: 'pass' as const,
              observed: null,
              expected: null,
              detail: null,
            }),
        },
        ['dmarc-policy'],
      ),
    },
  };
  return createCheckRegistry(
    Object.fromEntries(order.map((name) => [name, modules[name]])),
  );
}
