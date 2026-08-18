import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Resolver } from '../../../shared/resolver';
import type { Finding } from '../../../shared/types';
import { lookupTxt, normalizeDnsQueryName } from './dns';
import { walkDmarcTree } from './discovery';
import {
  isBasicDmarcRecord,
  normalizeDomain,
  type DmarcReportingUri,
  type ParsedDmarcRecord,
} from './record';

export type ExternalDestinationStatus =
  'internal' | 'self-hosted' | 'authorized' | 'unauthorized' | 'inconclusive';

export interface ExternalDestinationResult {
  readonly destinationDomain: string;
  readonly tags: readonly ('rua' | 'ruf')[];
  readonly uris: readonly string[];
  readonly status: ExternalDestinationStatus;
  readonly authorizationName: string | null;
  readonly remediation: string | null;
  readonly detail: string | null;
}

export interface ExternalDestinationAssessment {
  readonly destinations: readonly ExternalDestinationResult[];
  readonly checkedAuthorizationRecords: number;
  readonly truncated: boolean;
}

const MAX_DESTINATION_DOMAINS = 16;
const ENFORCEMENT_UNCERTAINTY =
  'Individual receiver enforcement has not been independently verified; some receivers may ignore reports to an unauthorized destination.';

export async function assessExternalDestinations(
  policyDomain: string,
  organisationalDomain: string,
  record: ParsedDmarcRecord,
  resolver: Resolver,
  reportingDomain?: string,
): Promise<ExternalDestinationAssessment> {
  const normalizedPolicyDomain = normalizeRequiredDomain(policyDomain);
  const normalizedOrganisationalDomain =
    normalizeRequiredDomain(organisationalDomain);
  const normalizedReportingDomain =
    reportingDomain === undefined
      ? null
      : normalizeRequiredDomain(reportingDomain);
  const grouped = groupDestinations(record);
  const entries = [...grouped.values()];
  const selected = entries.slice(0, MAX_DESTINATION_DOMAINS);
  const results: ExternalDestinationResult[] = [];
  let checkedAuthorizationRecords = 0;

  for (const destination of selected) {
    if (
      isWithinOrganisationalDomain(
        destination.destinationDomain,
        normalizedOrganisationalDomain,
      )
    ) {
      results.push(destinationResult(destination, 'internal', null));
      continue;
    }
    if (
      normalizedReportingDomain !== null &&
      isWithinOrganisationalDomain(
        destination.destinationDomain,
        normalizedReportingDomain,
      )
    ) {
      results.push(destinationResult(destination, 'self-hosted', null));
      continue;
    }

    const authorizationName = `${normalizedPolicyDomain}._report._dmarc.${destination.destinationDomain}`;
    if (normalizeDnsQueryName(authorizationName) === null) {
      results.push(
        destinationResult(
          destination,
          'inconclusive',
          null,
          'The required authorization name exceeds DNS limits or is invalid, so no safe publication instruction can be generated.',
        ),
      );
      continue;
    }
    let lookup;
    try {
      lookup = await lookupTxt(resolver, authorizationName);
    } catch {
      results.push(
        destinationResult(
          destination,
          'inconclusive',
          authorizationName,
          'The authorization TXT lookup did not return a conclusive DNS response.',
        ),
      );
      continue;
    }
    checkedAuthorizationRecords += 1;
    const authorized = lookup.records.some(isBasicDmarcRecord);
    results.push(
      destinationResult(
        destination,
        authorized ? 'authorized' : 'unauthorized',
        authorizationName,
      ),
    );
  }

  return Object.freeze({
    destinations: Object.freeze(results),
    checkedAuthorizationRecords,
    truncated: entries.length > MAX_DESTINATION_DOMAINS,
  });
}

export function isWithinOrganisationalDomain(
  candidateDomain: string,
  organisationalDomain: string,
): boolean {
  const candidate = normalizeRequiredDomain(candidateDomain);
  const organisational = normalizeRequiredDomain(organisationalDomain);
  return (
    candidate === organisational || candidate.endsWith(`.${organisational}`)
  );
}

interface GroupedDestination {
  readonly destinationDomain: string;
  readonly tags: Set<'rua' | 'ruf'>;
  readonly uris: Set<string>;
}

function groupDestinations(
  record: ParsedDmarcRecord,
): Map<string, GroupedDestination> {
  const grouped = new Map<string, GroupedDestination>();
  addDestinations(grouped, record.tags.rua ?? [], 'rua');
  addDestinations(grouped, record.tags.ruf ?? [], 'ruf');
  return grouped;
}

function addDestinations(
  grouped: Map<string, GroupedDestination>,
  uris: readonly DmarcReportingUri[],
  tag: 'rua' | 'ruf',
): void {
  for (const uri of uris) {
    if (uri.destinationDomain === null) continue;
    const current = grouped.get(uri.destinationDomain) ?? {
      destinationDomain: uri.destinationDomain,
      tags: new Set<'rua' | 'ruf'>(),
      uris: new Set<string>(),
    };
    current.tags.add(tag);
    current.uris.add(uri.uri);
    grouped.set(uri.destinationDomain, current);
  }
}

function destinationResult(
  destination: GroupedDestination,
  status: ExternalDestinationStatus,
  authorizationName: string | null,
  detail: string | null = null,
): ExternalDestinationResult {
  const remediation =
    status === 'unauthorized' && authorizationName !== null
      ? `Publish TXT ${authorizationName} with value "v=DMARC1;". ${ENFORCEMENT_UNCERTAINTY}`
      : null;
  return Object.freeze({
    destinationDomain: destination.destinationDomain,
    tags: Object.freeze([...destination.tags].sort()),
    uris: Object.freeze([...destination.uris].sort()),
    status,
    authorizationName,
    remediation,
    detail,
  });
}

function normalizeRequiredDomain(domain: string): string {
  const normalized = normalizeDomain(domain);
  if (normalized === null) throw new Error('DMARC domain is invalid.');
  return normalized;
}

const externalDestinationCheck = defineCheck(
  {
    id: 'dmarc-external-destination',
    category: 'dmarc',
    severity: 'warn',
    title: 'DMARC external report destinations',
    rationale:
      'External report consumers must authorize the policy domain before receivers can send aggregate or failure reports.',
    remediation:
      'Publish the exact per-policy authorization TXT record at each external destination.',
    async run(context): Promise<Finding> {
      let narrowed;
      try {
        narrowed = narrowAssessmentContext(context);
      } catch {
        return {
          checkId: 'dmarc-external-destination',
          status: 'skipped',
          observed: null,
          expected: 'A domain and DNS resolver',
          detail:
            'External destination assessment requires a valid domain and resolver.',
        };
      }
      let discovery;
      try {
        discovery = await walkDmarcTree(narrowed.domain, narrowed.resolver);
      } catch {
        return {
          checkId: 'dmarc-external-destination',
          status: 'error',
          observed: 'DNS tree walk failed',
          expected: 'A conclusive DMARC policy discovery result',
          detail:
            'A DNS error prevented external destination assessment; it is not treated as absent authorization.',
        };
      }
      if (discovery.policyDomain === null || discovery.policyRecord === null) {
        return {
          checkId: 'dmarc-external-destination',
          status: discovery.conclusive ? 'skipped' : 'error',
          observed: null,
          expected: 'An applicable DMARC policy containing rua or ruf',
          detail: discovery.conclusive
            ? 'No applicable DMARC policy was available for destination authorization checks.'
            : `Policy discovery was partial because DNS failed at ${discovery.failures.map(({ queryName }) => queryName).join(', ')}; absence cannot be concluded.`,
        };
      }

      let assessment;
      try {
        assessment = await assessExternalDestinations(
          discovery.policyDomain,
          discovery.organisationalDomain,
          discovery.policyRecord,
          narrowed.resolver,
          narrowed.reportingDomain,
        );
      } catch {
        return {
          checkId: 'dmarc-external-destination',
          status: 'error',
          observed: 'Authorization lookup failed',
          expected: 'Conclusive authorization TXT responses',
          detail:
            'A DNS error prevented authorization assessment; it is not reported as missing authorization.',
        };
      }
      if (assessment.destinations.length === 0) {
        return {
          checkId: 'dmarc-external-destination',
          status: 'skipped',
          observed: 'No report destination domains',
          expected: 'Reporting destinations to assess',
          detail:
            'Neither rua nor ruf provided a destination requiring authorization assessment.',
        };
      }

      const unauthorized = assessment.destinations.filter(
        ({ status }) => status === 'unauthorized',
      );
      const inconclusive = assessment.destinations.filter(
        ({ status }) => status === 'inconclusive',
      );
      const details = unauthorized
        .map(({ remediation }) => remediation)
        .filter((remediation): remediation is string => remediation !== null);
      details.push(
        ...inconclusive
          .map(({ destinationDomain, detail }) =>
            detail === null ? null : `${destinationDomain}: ${detail}`,
          )
          .filter((detail): detail is string => detail !== null),
      );
      if (!discovery.conclusive) {
        details.push(
          `Policy discovery was partial at ${discovery.failures.map(({ queryName }) => queryName).join(', ')}; successful ancestor evidence was retained.`,
        );
      }
      if (assessment.truncated) {
        details.push(
          `Only the first ${String(MAX_DESTINATION_DOMAINS)} unique destination domains were checked to keep DNS work bounded.`,
        );
      }
      if (details.length === 0) {
        details.push(
          narrowed.reportingDomain === undefined
            ? 'The configured reporting domain was unavailable, so self-hosted destination recognition was not assessable and this result is not reported as a pass.'
            : 'Every destination was internal, self-hosted, or had a valid authorization record.',
        );
      }

      return {
        checkId: 'dmarc-external-destination',
        status:
          inconclusive.length > 0 || !discovery.conclusive
            ? 'error'
            : unauthorized.length > 0 || assessment.truncated
              ? 'warn'
              : narrowed.reportingDomain === undefined
                ? 'skipped'
                : 'pass',
        observed: assessment.destinations
          .map(
            ({ destinationDomain, status, tags }) =>
              `${tags.join('+')}:${destinationDomain}=${status}`,
          )
          .join(', '),
        expected:
          'Every external destination authorizes the policy domain, with self-hosted reporting recognized',
        detail: details.join(' '),
      };
    },
  },
  ['dmarc-policy'],
);

export default externalDestinationCheck;
