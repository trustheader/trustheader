import type { Resolver } from '../../../shared/resolver';
import {
  isDkimSelectorObservation,
  narrowAssessmentContext,
} from '../../context';
import { defineCheck } from '../../registry';
import { decodeTxtPresentation } from '../txt';
import { parseDkimRecord } from './record';
import type { Finding } from '../../../shared/types';
import selectorCatalogueData from '../../data/dkim/selector-catalogue.json' with { type: 'json' };

export interface DkimSelectorCatalogueCoverage {
  readonly bestEffort: true;
  readonly complete: false;
  readonly limitation: string;
  readonly contributionGuide: string;
}

export interface DkimStaticSelectorEntry {
  readonly selector: string;
  readonly operator: string;
  readonly sourceUrl: string;
}

export interface DkimRotationConvention {
  readonly template: string;
  readonly operator: string;
  readonly sourceUrl: string;
  readonly period: 'day' | 'month';
  readonly lookBehind: number;
  readonly lookAhead: number;
}

export interface DkimSelectorCatalogueData {
  readonly version: number;
  readonly coverage: DkimSelectorCatalogueCoverage;
  readonly staticSelectors: readonly DkimStaticSelectorEntry[];
  readonly rotationConventions: readonly DkimRotationConvention[];
}

export interface DkimSelectorCandidate {
  readonly selector: string;
  readonly operator: string;
  readonly sourceUrl: string;
  readonly origin: 'curated' | 'generated';
}

export interface DkimSelectorSweepOptions {
  readonly atEpochMs?: number;
  readonly catalogue?: DkimSelectorCatalogueData;
}

export interface DkimSelectorSweepMetadata extends DkimSelectorCatalogueCoverage {
  readonly method: 'selector-catalogue';
  readonly candidateCount: number;
  readonly generatedAt: number;
}

export interface DkimSelectorSweepHit extends DkimSelectorCandidate {
  readonly dnsName: string;
  readonly dkimRecordCount: number;
}

export interface DkimSelectorSweepFailure {
  readonly selector: string;
  readonly dnsName: string;
  readonly reason: 'dns-error' | 'inconclusive-response';
}

export interface DkimSelectorSweepResult {
  readonly metadata: DkimSelectorSweepMetadata;
  readonly hits: readonly DkimSelectorSweepHit[];
  readonly failures: readonly DkimSelectorSweepFailure[];
}

const MAX_GENERATED_SELECTORS_PER_CONVENTION = 62;
export const DKIM_SELECTOR_CATALOGUE = parseDkimSelectorCatalogue(
  selectorCatalogueData,
);

export function expandDkimSelectorCatalogue(
  catalogue: DkimSelectorCatalogueData,
  atEpochMs: number,
): readonly DkimSelectorCandidate[] {
  if (!Number.isFinite(atEpochMs) || atEpochMs < 0) {
    throw new Error('DKIM selector catalogue timestamp is invalid.');
  }
  const candidates: DkimSelectorCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of catalogue.staticSelectors) {
    addCandidate(candidates, seen, entry, 'curated');
  }
  const current = new Date(atEpochMs);

  for (const convention of catalogue.rotationConventions) {
    const generatedCount = convention.lookBehind + convention.lookAhead + 1;
    if (
      !Number.isSafeInteger(convention.lookBehind) ||
      !Number.isSafeInteger(convention.lookAhead) ||
      convention.lookBehind < 0 ||
      convention.lookAhead < 0 ||
      generatedCount > MAX_GENERATED_SELECTORS_PER_CONVENTION
    ) {
      throw new Error('DKIM selector rotation range is invalid.');
    }
    for (
      let offset = -convention.lookBehind;
      offset <= convention.lookAhead;
      offset += 1
    ) {
      const date = rotationDate(current, convention.period, offset);
      const year = String(date.getUTCFullYear()).padStart(4, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const day = String(date.getUTCDate()).padStart(2, '0');
      const token = convention.period === 'month' ? '{YYYYMM}' : '{YYYYMMDD}';
      if (!convention.template.includes(token)) {
        throw new Error('DKIM selector rotation template is invalid.');
      }
      addCandidate(
        candidates,
        seen,
        {
          selector: convention.template.replace(
            token,
            year + month + (convention.period === 'day' ? day : ''),
          ),
          operator: convention.operator,
          sourceUrl: convention.sourceUrl,
        },
        'generated',
      );
    }
  }

  return Object.freeze(candidates);
}

function rotationDate(
  current: Date,
  period: DkimRotationConvention['period'],
  offset: number,
): Date {
  return period === 'month'
    ? new Date(
        Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + offset, 1),
      )
    : new Date(
        Date.UTC(
          current.getUTCFullYear(),
          current.getUTCMonth(),
          current.getUTCDate() + offset,
        ),
      );
}

function addCandidate(
  candidates: DkimSelectorCandidate[],
  seen: Set<string>,
  entry: DkimStaticSelectorEntry,
  origin: DkimSelectorCandidate['origin'],
): void {
  const selector = entry.selector.trim().toLowerCase();
  if (
    selector === '' ||
    selector.length > 253 ||
    selector.includes('..') ||
    /\s/u.test(selector) ||
    entry.operator.trim() === '' ||
    entry.sourceUrl.trim() === ''
  ) {
    throw new Error('DKIM selector catalogue entry is invalid.');
  }
  if (seen.has(selector)) return;
  seen.add(selector);
  candidates.push(
    Object.freeze({
      selector,
      operator: entry.operator,
      sourceUrl: entry.sourceUrl,
      origin,
    }),
  );
}

export async function sweepDkimSelectors(
  domain: string,
  resolver: Resolver,
  options: DkimSelectorSweepOptions = {},
): Promise<DkimSelectorSweepResult> {
  const normalizedDomain = domain.trim().toLowerCase().replace(/\.$/u, '');
  if (
    normalizedDomain === '' ||
    normalizedDomain.length > 253 ||
    normalizedDomain.includes('..') ||
    /\s/u.test(normalizedDomain)
  ) {
    throw new Error('DKIM selector sweep domain is invalid.');
  }
  const catalogue = options.catalogue ?? DKIM_SELECTOR_CATALOGUE;
  const generatedAt = options.atEpochMs ?? Date.now();
  const candidates = expandDkimSelectorCatalogue(catalogue, generatedAt);
  const hits: DkimSelectorSweepHit[] = [];
  const failures: DkimSelectorSweepFailure[] = [];

  for (const candidate of candidates) {
    const dnsName = `${candidate.selector}._domainkey.${normalizedDomain}`;
    let response;
    try {
      response = await resolver.query(dnsName, 'TXT');
    } catch {
      failures.push(
        Object.freeze({
          selector: candidate.selector,
          dnsName,
          reason: 'dns-error' as const,
        }),
      );
      continue;
    }
    if (response.transport !== 'json') {
      failures.push(
        Object.freeze({
          selector: candidate.selector,
          dnsName,
          reason: 'inconclusive-response' as const,
        }),
      );
      continue;
    }
    if (response.message.Status === 3) continue;
    if (response.message.Status !== 0) {
      failures.push(
        Object.freeze({
          selector: candidate.selector,
          dnsName,
          reason: 'inconclusive-response' as const,
        }),
      );
      continue;
    }
    const dkimRecordCount = (response.message.Answer ?? []).filter(
      ({ type, data }) => {
        if (type !== 16) return false;
        const raw = decodeTxtPresentation(data, { allowUnquoted: true });
        return raw !== null && parseDkimRecord(raw).valid;
      },
    ).length;
    if (dkimRecordCount === 0) continue;
    hits.push(Object.freeze({ ...candidate, dnsName, dkimRecordCount }));
  }

  return Object.freeze({
    metadata: Object.freeze({
      method: 'selector-catalogue' as const,
      ...catalogue.coverage,
      candidateCount: candidates.length,
      generatedAt,
    }),
    hits: Object.freeze(hits),
    failures: Object.freeze(failures),
  });
}

function parseDkimSelectorCatalogue(value: unknown): DkimSelectorCatalogueData {
  if (!isRecord(value) || !isRecord(value.coverage)) {
    throw new Error('DKIM selector catalogue data is invalid.');
  }
  const { version, coverage, staticSelectors, rotationConventions } = value;
  if (
    version !== 1 ||
    coverage.bestEffort !== true ||
    coverage.complete !== false ||
    typeof coverage.limitation !== 'string' ||
    typeof coverage.contributionGuide !== 'string' ||
    !Array.isArray(staticSelectors) ||
    !Array.isArray(rotationConventions)
  ) {
    throw new Error('DKIM selector catalogue data is invalid.');
  }

  return Object.freeze({
    version,
    coverage: Object.freeze({
      bestEffort: true,
      complete: false,
      limitation: coverage.limitation,
      contributionGuide: coverage.contributionGuide,
    }),
    staticSelectors: Object.freeze(staticSelectors.map(parseStaticEntry)),
    rotationConventions: Object.freeze(
      rotationConventions.map(parseRotationConvention),
    ),
  });
}

function parseStaticEntry(value: unknown): DkimStaticSelectorEntry {
  if (
    !isRecord(value) ||
    typeof value.selector !== 'string' ||
    typeof value.operator !== 'string' ||
    typeof value.sourceUrl !== 'string'
  ) {
    throw new Error('DKIM selector catalogue data is invalid.');
  }
  return Object.freeze({
    selector: value.selector,
    operator: value.operator,
    sourceUrl: value.sourceUrl,
  });
}

function parseRotationConvention(value: unknown): DkimRotationConvention {
  if (
    !isRecord(value) ||
    typeof value.template !== 'string' ||
    typeof value.operator !== 'string' ||
    typeof value.sourceUrl !== 'string' ||
    (value.period !== 'day' && value.period !== 'month') ||
    typeof value.lookBehind !== 'number' ||
    typeof value.lookAhead !== 'number'
  ) {
    throw new Error('DKIM selector catalogue data is invalid.');
  }
  return Object.freeze({
    template: value.template,
    operator: value.operator,
    sourceUrl: value.sourceUrl,
    period: value.period,
    lookBehind: value.lookBehind,
    lookAhead: value.lookAhead,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const selectorSweepCheck = defineCheck({
  id: 'dkim-selector-catalogue',
  category: 'dkim',
  severity: 'info',
  title: 'DKIM selector catalogue discovery',
  rationale:
    'A bounded catalogue can discover some selectors before aggregate-report observations exist.',
  remediation:
    'Treat catalogue results as leads only and rely on selectors observed in aggregate reports for the authoritative inventory.',
  async run(context): Promise<Finding> {
    const observationHistory = selectorObservationHistory(context);
    if (observationHistory.kind === 'invalid') {
      return selectorSweepFinding(
        'error',
        'Invalid selector observation input',
        'Stored selector observations did not match the expected collection shape.',
      );
    }
    let narrowed;
    try {
      narrowed = narrowAssessmentContext(context);
    } catch {
      return selectorSweepFinding(
        'skipped',
        null,
        'A valid assessment domain, resolver, and selector-history input are required.',
      );
    }
    const observedSelectorCount =
      observationHistory.kind === 'present'
        ? observationHistory.count
        : narrowed.knownDkimSelectors?.length;
    if (observedSelectorCount === undefined) {
      return selectorSweepFinding(
        'skipped',
        null,
        'Selector history was not loaded, so the fallback cannot distinguish unavailable history from an empty history.',
      );
    }
    if (observedSelectorCount > 0) {
      return selectorSweepFinding(
        'skipped',
        `${String(observedSelectorCount)} report-observed selectors`,
        'Stored report observations are authoritative, so the catalogue fallback was not run.',
      );
    }

    const result = await sweepDkimSelectors(
      narrowed.domain,
      narrowed.resolver,
      narrowed.now === undefined ? {} : { atEpochMs: narrowed.now },
    );
    if (
      result.metadata.candidateCount > 0 &&
      result.failures.length === result.metadata.candidateCount
    ) {
      return selectorSweepFinding(
        'error',
        'No conclusive catalogue lookups',
        'Every catalogue lookup failed; this is not evidence that the domain has no DKIM selectors.',
      );
    }

    const observed =
      result.hits.length === 0
        ? 'No catalogue selector records found'
        : result.hits
            .map(({ selector, operator }) => `${selector} (${operator})`)
            .join(', ');
    const partial =
      result.failures.length === 0
        ? ''
        : ` ${String(result.failures.length)} of ${String(result.metadata.candidateCount)} lookups were inconclusive.`;
    return selectorSweepFinding(
      'info',
      observed,
      `${result.metadata.limitation}${partial}`,
    );
  },
});

function selectorSweepFinding(
  status: Finding['status'],
  observed: string | null,
  detail: string,
): Finding {
  return {
    checkId: 'dkim-selector-catalogue',
    status,
    observed,
    expected: 'Best-effort discovery only; the inventory is incomplete',
    detail,
  };
}

type SelectorObservationHistory =
  | { readonly kind: 'absent' | 'invalid' }
  | { readonly kind: 'present'; readonly count: number };

function selectorObservationHistory(
  value: unknown,
): SelectorObservationHistory {
  if (!isRecord(value) || !('dkimSelectorObservations' in value)) {
    return { kind: 'absent' };
  }
  if (
    !Array.isArray(value.dkimSelectorObservations) ||
    !value.dkimSelectorObservations.every(isDkimSelectorObservation)
  ) {
    return { kind: 'invalid' };
  }
  return { kind: 'present', count: value.dkimSelectorObservations.length };
}

export default selectorSweepCheck;
