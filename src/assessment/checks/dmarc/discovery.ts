import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Resolver } from '../../../shared/resolver';
import type { Finding } from '../../../shared/types';
import { lookupTxt } from './dns';
import {
  assessDmarcRecords,
  normalizeDomain,
  type ParsedDmarcRecord,
} from './record';

export type DmarcDiscoveryMethod = 'psl' | 'treewalk';

export interface DmarcRecordLocation {
  readonly domain: string;
  readonly record: ParsedDmarcRecord;
}

export interface DmarcTreeWalkFailure {
  readonly domain: string;
  readonly queryName: string;
  readonly reason: 'dns-error';
}

export interface DmarcTreeWalkResult {
  readonly subjectDomain: string;
  readonly queryNames: readonly string[];
  readonly recordLocations: readonly DmarcRecordLocation[];
  readonly ambiguousDomains: readonly string[];
  readonly failures: readonly DmarcTreeWalkFailure[];
  readonly conclusive: boolean;
  readonly policyDomain: string | null;
  readonly policyRecord: ParsedDmarcRecord | null;
  readonly organisationalDomain: string;
  readonly stoppedBy: 'psd-n' | 'psd-y' | 'exhausted' | 'query-cap';
}

export interface DiscoveryComparison {
  readonly treeWalkOrganisationalDomain: string;
  readonly pslOrganisationalDomain: string;
  readonly diverges: boolean;
}

export interface DiscoveryObservation {
  readonly receiver: string;
  readonly discoveryMethod: DmarcDiscoveryMethod;
}

export interface ReceiverDiscoverySummary {
  readonly receiver: string;
  readonly psl: number;
  readonly treewalk: number;
  readonly total: number;
}

const MAX_TREE_WALK_QUERIES = 8;

/** Implements the complete bounded walk from RFC 9989 section 4.10. */
export async function walkDmarcTree(
  subjectDomain: string,
  resolver: Resolver,
): Promise<DmarcTreeWalkResult> {
  const normalized = normalizeDomain(subjectDomain);
  if (normalized === null) throw new Error('DMARC subject domain is invalid.');

  const targets = treeWalkTargets(normalized);
  const queryNames: string[] = [];
  const recordLocations: DmarcRecordLocation[] = [];
  const ambiguousDomains: string[] = [];
  const failures: DmarcTreeWalkFailure[] = [];
  let stoppedBy: DmarcTreeWalkResult['stoppedBy'] =
    targets.length === MAX_TREE_WALK_QUERIES ? 'query-cap' : 'exhausted';

  for (const target of targets) {
    const queryName = `_dmarc.${target}`;
    queryNames.push(queryName);
    let lookup;
    try {
      lookup = await lookupTxt(resolver, queryName);
    } catch {
      failures.push(
        Object.freeze({ domain: target, queryName, reason: 'dns-error' }),
      );
      continue;
    }
    const assessment = assessDmarcRecords(lookup.records);
    if (assessment.status === 'multiple') {
      ambiguousDomains.push(target);
      continue;
    }

    const record = assessment.records[0];
    if (record === undefined) continue;
    recordLocations.push(Object.freeze({ domain: target, record }));
    if (record.tags.psd === 'n' || record.tags.psd === 'y') {
      stoppedBy = record.tags.psd === 'n' ? 'psd-n' : 'psd-y';
      break;
    }
  }

  const organisationalDomain = selectOrganisationalDomain(
    normalized,
    recordLocations,
  );
  const applicable = recordLocations.find(
    ({ record }) => record.effectivePolicy !== null,
  );

  return Object.freeze({
    subjectDomain: normalized,
    queryNames: Object.freeze(queryNames),
    recordLocations: Object.freeze(recordLocations),
    ambiguousDomains: Object.freeze(ambiguousDomains),
    failures: Object.freeze(failures),
    conclusive: failures.length === 0,
    policyDomain: applicable?.domain ?? null,
    policyRecord: applicable?.record ?? null,
    organisationalDomain,
    stoppedBy,
  });
}

export function treeWalkTargets(subjectDomain: string): readonly string[] {
  const normalized = normalizeDomain(subjectDomain);
  if (normalized === null) throw new Error('DMARC subject domain is invalid.');
  const originalLabels = normalized.split('.');
  const targets = [normalized];
  let labels = originalLabels;

  if (labels.length >= MAX_TREE_WALK_QUERIES) {
    labels = labels.slice(-7);
  } else {
    labels = labels.slice(1);
  }

  while (labels.length > 0 && targets.length < MAX_TREE_WALK_QUERIES) {
    targets.push(labels.join('.'));
    labels = labels.slice(1);
  }
  return Object.freeze(targets);
}

export function compareDiscoveryWithPsl(
  treeWalkOrganisationalDomain: string,
  pslOrganisationalDomain: string,
): DiscoveryComparison {
  const treewalk = normalizeDomain(treeWalkOrganisationalDomain);
  const psl = normalizeDomain(pslOrganisationalDomain);
  if (treewalk === null || psl === null) {
    throw new Error('Organisational domain comparison input is invalid.');
  }
  return Object.freeze({
    treeWalkOrganisationalDomain: treewalk,
    pslOrganisationalDomain: psl,
    diverges: treewalk !== psl,
  });
}

export function summarizeDiscoveryMethods(
  observations: readonly DiscoveryObservation[],
): readonly ReceiverDiscoverySummary[] {
  const summaries = new Map<
    string,
    { receiver: string; psl: number; treewalk: number }
  >();
  for (const observation of observations) {
    const receiver = observation.receiver.trim();
    if (receiver === '')
      throw new Error('Discovery receiver must not be empty.');
    const current = summaries.get(receiver) ?? {
      receiver,
      psl: 0,
      treewalk: 0,
    };
    current[observation.discoveryMethod] += 1;
    summaries.set(receiver, current);
  }
  return Object.freeze(
    [...summaries.values()]
      .sort((left, right) => left.receiver.localeCompare(right.receiver))
      .map((summary) =>
        Object.freeze({
          ...summary,
          total: summary.psl + summary.treewalk,
        }),
      ),
  );
}

function selectOrganisationalDomain(
  subjectDomain: string,
  locations: readonly DmarcRecordLocation[],
): string {
  for (const location of locations) {
    if (location.record.tags.psd === 'n') return location.domain;
    if (location.domain !== subjectDomain && location.record.tags.psd === 'y') {
      return oneLabelBelow(subjectDomain, location.domain);
    }
  }

  return locations.at(-1)?.domain ?? subjectDomain;
}

function oneLabelBelow(subjectDomain: string, ancestor: string): string {
  const subjectLabels = subjectDomain.split('.');
  const ancestorLabels = ancestor.split('.');
  const precedingIndex = subjectLabels.length - ancestorLabels.length - 1;
  if (precedingIndex < 0) return subjectDomain;
  return subjectLabels.slice(precedingIndex).join('.');
}

const organisationalDomainCheck = defineCheck({
  id: 'dmarc-organisational-domain',
  category: 'dmarc',
  severity: 'warn',
  title: 'DMARC organisational domain discovery',
  rationale:
    'Current DMARC policy and relaxed alignment use a bounded DNS tree walk rather than a suffix list.',
  remediation:
    'Publish psd=n at the intended organisational boundary or correct an unintended psd=y boundary.',
  async run(context): Promise<Finding> {
    let narrowed;
    try {
      narrowed = narrowAssessmentContext(context);
    } catch {
      return {
        checkId: 'dmarc-organisational-domain',
        status: 'skipped',
        observed: null,
        expected: 'A domain and DNS resolver',
        detail:
          'Organisational-domain discovery requires a valid domain and resolver.',
      };
    }
    let result;
    try {
      result = await walkDmarcTree(narrowed.domain, narrowed.resolver);
    } catch {
      return {
        checkId: 'dmarc-organisational-domain',
        status: 'error',
        observed: 'DNS tree walk failed',
        expected: 'A conclusive bounded DMARC tree walk',
        detail:
          'A DNS error prevented organisational-domain discovery; it is not treated as a missing record.',
      };
    }
    const ambiguity =
      result.ambiguousDomains.length === 0
        ? ''
        : ` Multiple records were discarded at ${result.ambiguousDomains.join(', ')}.`;
    const failures =
      result.failures.length === 0
        ? ''
        : ` DNS did not return a conclusive answer at ${result.failures.map(({ queryName }) => queryName).join(', ')}; successful ancestor evidence was retained but the result is partial.`;
    let pslDomain: string | null | undefined;
    try {
      pslDomain = narrowed.publicSuffixIndex?.organisationalDomain(
        result.subjectDomain,
      );
    } catch {
      pslDomain = null;
    }
    const comparison =
      pslDomain === undefined || pslDomain === null
        ? null
        : compareDiscoveryWithPsl(result.organisationalDomain, pslDomain);
    return {
      checkId: 'dmarc-organisational-domain',
      status: !result.conclusive
        ? 'error'
        : result.ambiguousDomains.length > 0
          ? 'warn'
          : comparison === null
            ? 'skipped'
            : comparison.diverges
              ? 'warn'
              : 'pass',
      observed: `${result.organisationalDomain} via ${String(result.queryNames.length)} bounded queries${result.conclusive ? '' : ' (partial)'}`,
      expected:
        'The RFC 9989 tree walk and legacy public-suffix method agree, with receiver migration evidence reported separately',
      detail:
        `The RFC 9989 tree walk selected ${result.organisationalDomain} and stopped by ${result.stoppedBy}.` +
        `${ambiguity}${failures}` +
        (comparison === null
          ? ' The legacy public-suffix index was unavailable, so comparison was skipped and is not asserted as a pass.'
          : comparison.diverges
            ? ` The legacy public-suffix method selected ${comparison.pslOrganisationalDomain}; the divergence is surfaced explicitly.`
            : ` The legacy public-suffix method also selected ${comparison.pslOrganisationalDomain}.`),
    };
  },
});

export default organisationalDomainCheck;
