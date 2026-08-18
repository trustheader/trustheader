import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Finding } from '../../../shared/types';
import { analyzeSpf } from './analyzer';

const checkId = 'spf-address-space';

export default defineCheck(
  {
    id: checkId,
    category: 'spf',
    severity: 'warn',
    title: 'SPF authorised address space',
    rationale:
      'Resolving the full policy tree reveals unexpectedly broad authorization, dynamic policy, and copied ranges that can become stale.',
    remediation:
      'Narrow literal prefixes, preserve legitimate dynamic authorization, and automate refreshes for deliberately flattened records.',
    async run(context): Promise<Finding> {
      let narrowed;
      try {
        narrowed = narrowAssessmentContext(context);
      } catch {
        return finding(
          'skipped',
          null,
          'Assessable SPF authorization tree',
          'Address-space assessment requires a domain and DNS resolver.',
        );
      }
      const analysis = await analyzeSpf(narrowed);
      if (analysis.recordState !== 'valid') {
        return finding(
          'skipped',
          null,
          'Assessable SPF authorization tree',
          'Address space is not assessable until the SPF record is present and valid.',
        );
      }

      const observed = `${analysis.authorizedIpv4Addresses} IPv4 and ${analysis.authorizedIpv6Addresses} IPv6 addresses statically enumerable`;
      const notes: string[] = [];
      if (analysis.overBroadPrefixes.length > 0) {
        notes.push(
          `Over-broad prefixes: ${analysis.overBroadPrefixes.map(({ source, reason }) => `${source} (${reason})`).join('; ')}`,
        );
      }
      if (analysis.dynamicAuthorization) {
        notes.push(
          'An exists mechanism using the source-IP macro is legitimate dynamic authorization and is non-enumerable, so it is not scored as broad.',
        );
      }
      if (analysis.hasMacro) {
        notes.push(
          'Macro-expanded DNS names vary by message or connection inputs; cache only by the fully expanded query name and preserve DNS TTL semantics.',
        );
      }
      if (analysis.nonEnumerableTerms.length > 0) {
        notes.push(
          `Non-enumerable terms: ${analysis.nonEnumerableTerms.join(', ')}.`,
        );
      }
      if (analysis.flatteningDetail !== null)
        notes.push(analysis.flatteningDetail);
      if (notes.length === 0) {
        notes.push(
          'The recursively resolved authorization tree is statically enumerable.',
        );
      }

      const status =
        analysis.overBroadPrefixes.length > 0 || analysis.likelyFlattened
          ? 'warn'
          : analysis.dynamicAuthorization || analysis.hasMacro
            ? 'info'
            : 'pass';
      return finding(
        status,
        observed,
        'No unjustifiably broad or stale authorization',
        notes.join(' '),
      );
    },
  },
  ['spf-record', 'spf-lookup-count'],
);

function finding(
  status: Finding['status'],
  observed: string | null,
  expected: string,
  detail: string,
): Finding {
  return { checkId, status, observed, expected, detail };
}
