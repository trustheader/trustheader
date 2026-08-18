import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Check, Finding } from '../../../shared/types';

import {
  hasAddress,
  hasIpv6,
  isIpLiteral,
  jsonQuery,
  parseMxRecords,
  records,
} from './dns';

const check: Check = {
  id: 'mx-hygiene',
  category: 'mx',
  severity: 'critical',
  title: 'MX routing hygiene',
  rationale:
    'MX targets must be directly addressable host names; aliases and address literals break interoperable mail routing.',
  remediation:
    'Use directly addressable MX hosts, provide redundant targets where appropriate, and remove wildcard DNS from MX host namespaces.',
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    const mxResponse = await jsonQuery(context, context.domain, 'MX');
    if (mxResponse.Status !== 0) {
      return finding('fail', 'MX lookup did not return NOERROR.', null);
    }
    const mxRecords = parseMxRecords(mxResponse);
    if (mxRecords.length === 0) {
      return finding(
        'info',
        'No explicit MX records were found; implicit A/AAAA delivery is outside this structural check.',
        null,
      );
    }
    if (mxRecords.some((record) => record.host === '')) {
      return finding('info', 'Null MX is assessed by mx-null.', null);
    }

    const criticalIssues: string[] = [];
    const warnings: string[] = [];
    const informational: string[] = [];
    const viableTargets = new Set<string>();
    let anyIpv6 = false;
    for (const mx of mxRecords) {
      if (isIpLiteral(mx.host)) {
        criticalIssues.push(`MX target ${mx.host} is an IP literal.`);
        continue;
      }
      const cname = await jsonQuery(context, mx.host, 'CNAME');
      if (records(cname, 5).length > 0) {
        criticalIssues.push(
          `MX target ${mx.host} is a CNAME, prohibited by RFC 2181 section 10.3.`,
        );
      }
      const addresses = await jsonQuery(context, mx.host, 'A');
      const ipv6 = await jsonQuery(context, mx.host, 'AAAA');
      if (!hasAddress(addresses) && !hasAddress(ipv6)) {
        criticalIssues.push(`MX target ${mx.host} has no A or AAAA record.`);
      } else {
        viableTargets.add(mx.host);
      }
      anyIpv6 ||= hasIpv6(ipv6);
    }

    const priorities = new Map<number, number>();
    for (const mx of mxRecords) {
      priorities.set(mx.preference, (priorities.get(mx.preference) ?? 0) + 1);
    }
    const duplicatePriorities = [...priorities.entries()]
      .filter(([, count]) => count > 1)
      .map(([priority]) => String(priority));
    if (duplicatePriorities.length > 0) {
      informational.push(
        `Duplicate MX priorities (${duplicatePriorities.join(', ')}) are legal but reduce deterministic preference ordering.`,
      );
    }
    if (viableTargets.size === 1) {
      warnings.push(
        'Only one addressable MX target creates a single point of failure.',
      );
    }
    if (!anyIpv6) {
      informational.push(
        'No MX target publishes AAAA; IPv6 mail delivery readiness is absent.',
      );
    }

    const wildcardProbe = `mx-probe-${crypto.randomUUID().replaceAll('-', '')}.${context.domain}`;
    const wildcardA = await jsonQuery(context, wildcardProbe, 'A');
    const wildcardAaaa = await jsonQuery(context, wildcardProbe, 'AAAA');
    if (hasAddress(wildcardA) || hasAddress(wildcardAaaa)) {
      warnings.push(
        'A known-garbage MX-host probe resolved, indicating wildcard DNS interference.',
      );
    }

    if (
      criticalIssues.length === 0 &&
      warnings.length === 0 &&
      informational.length === 0
    ) {
      return finding(
        'pass',
        `${String(mxRecords.length)} addressable MX targets.`,
        null,
      );
    }
    const status =
      criticalIssues.length > 0
        ? 'fail'
        : warnings.length > 0
          ? 'warn'
          : 'info';
    return finding(
      status,
      [...criticalIssues, ...warnings, ...informational].join(' '),
      null,
    );
  },
};

export default defineCheck(check);

function finding(
  status: Finding['status'],
  detail: string,
  observed: string | null,
): Finding {
  return {
    checkId: 'mx-hygiene',
    status,
    observed,
    expected: null,
    detail,
  };
}
