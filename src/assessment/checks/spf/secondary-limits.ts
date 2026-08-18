import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Finding } from '../../../shared/types';
import { analyzeSpf, type SpfAnalysis } from './analyzer';

const checkId = 'spf-policy-strength';

export default defineCheck(
  {
    id: checkId,
    category: 'spf',
    severity: 'critical',
    title: 'SPF secondary limits and policy strength',
    rationale:
      'Address-query and void-query limits prevent DNS abuse, while the all qualifier states how unauthorised senders are treated.',
    remediation:
      'Keep each mx mechanism within ten address queries, avoid ptr, remain within two void lookups, and publish an intentional all qualifier.',
    async run(context): Promise<Finding> {
      let narrowed;
      try {
        narrowed = narrowAssessmentContext(context);
      } catch {
        return finding(
          'skipped',
          null,
          'Assessable SPF policy and limits',
          'Policy-strength assessment requires a domain and DNS resolver.',
        );
      }
      const analysis = await analyzeSpf(narrowed);
      if (
        analysis.recordState !== 'valid' ||
        analysis.policyStrength === null
      ) {
        return finding(
          'skipped',
          null,
          'Assessable SPF policy and limits',
          'Policy strength is not assessable until the SPF record is present and valid.',
        );
      }

      const limits = limitDetail(analysis);
      if (exceedsSecondaryLimits(analysis)) {
        return finding(
          'fail',
          limits,
          'At most 10 mx address queries and 2 void lookups',
          policyDetail(analysis, limits),
        );
      }
      if (analysis.policyStrength === 'critical') {
        return finding(
          'fail',
          '+all',
          'An intentional restrictive all qualifier',
          `+all authorizes every source and nullifies SPF. ${policyDetail(analysis, limits)}`,
        );
      }
      if (analysis.policyStrength === 'gap' || analysis.ptrDeprecated) {
        return finding(
          'warn',
          analysis.policyStrength === 'gap'
            ? '?all or implicit ?all'
            : 'Deprecated ptr mechanism',
          'An intentional policy without ptr',
          policyDetail(analysis, limits),
        );
      }
      return finding(
        'info',
        analysis.policyStrength === 'softfail' ? '~all' : '-all',
        'Policy choice recorded',
        policyDetail(analysis, limits),
      );
    },
  },
  ['spf-record'],
);

type SecondaryLimitAnalysis = Pick<
  SpfAnalysis,
  'mxAddressLimitExceeded' | 'ptrAddressLimitStatus' | 'voidLookupLimitExceeded'
>;

export function exceedsSecondaryLimits(
  analysis: SecondaryLimitAnalysis,
): boolean {
  return (
    analysis.mxAddressLimitExceeded ||
    analysis.ptrAddressLimitStatus === 'exceeded' ||
    analysis.voidLookupLimitExceeded
  );
}

function limitDetail(analysis: SpfAnalysis): string {
  const ptr =
    analysis.ptrAddressLimitStatus === 'not-assessable'
      ? 'ptr address limit not assessable without a connection source IP'
      : `ptr address limit status=${analysis.ptrAddressLimitStatus}`;
  return `mx address limit exceeded=${String(analysis.mxAddressLimitExceeded)}; void lookups=${String(analysis.voidLookupCount)}; ${ptr}; ptr deprecated=${String(analysis.ptrDeprecated)}`;
}

function policyDetail(analysis: SpfAnalysis, limits: string): string {
  const strength =
    analysis.policyStrength === 'softfail'
      ? '~all expresses softfail.'
      : analysis.policyStrength === 'fail'
        ? '-all expresses fail.'
        : analysis.policyStrength === 'gap'
          ? '?all and a missing all both express no conclusive policy.'
          : '+all authorizes every source.';
  return `${strength} This is policy information, not a standalone pass or fail: SPF authenticates the envelope identity and does not by itself prevent display-name spoofing. ${limits}`;
}

function finding(
  status: Finding['status'],
  observed: string | null,
  expected: string,
  detail: string,
): Finding {
  return { checkId, status, observed, expected, detail };
}
