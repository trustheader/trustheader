import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Check, Finding } from '../../../shared/types';
import type { DnsResponse } from '../../../shared/resolver';

import { parseWireMessage } from './wire';

const check: Check = {
  id: 'dnssec-chain-broken',
  category: 'dnssec',
  severity: 'critical',
  title: 'Broken DNSSEC chain',
  rationale:
    'A broken DNSSEC chain makes validating resolvers fail all resolution for the domain, not only mail lookups.',
  remediation:
    'Repair the DS/DNSKEY/signature chain and verify the result with independent validating resolvers.',
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    const primaryValidated = wire(
      await context.resolver.query(context.domain, 'A', {
        dnssec: true,
        checkingDisabled: false,
        transport: 'wire',
      }),
    );
    const primaryUnchecked = wire(
      await context.resolver.query(context.domain, 'A', {
        dnssec: true,
        checkingDisabled: true,
        transport: 'wire',
      }),
    );
    const secondaryValidated = wire(
      await context.resolver.query(context.domain, 'A', {
        dnssec: true,
        checkingDisabled: false,
        resolver: 'secondary',
        transport: 'wire',
      }),
    );
    const ede = [
      ...primaryValidated.extendedDnsErrors,
      ...primaryUnchecked.extendedDnsErrors,
    ];
    if (
      primaryValidated.status === 2 &&
      primaryUnchecked.status === 0 &&
      primaryUnchecked.records.some(
        (record) => record.section === 'answer' && record.type === 1,
      )
    ) {
      return result(
        'fail',
        `Validated resolution returns SERVFAIL while CD=1 returns data: the DNSSEC chain is broken and prevents all validating resolution.${ede.length === 0 ? '' : ` ${ede.join('; ')}`}`,
      );
    }
    if (primaryValidated.status === 3 && primaryUnchecked.status === 3) {
      return result(
        'skipped',
        'The queried name is absent; this does not establish DNSSEC deployment.',
      );
    }
    if (primaryValidated.status !== 0 || primaryUnchecked.status !== 0) {
      return result(
        'skipped',
        'DNS response status does not permit a DNSSEC-chain differential.',
      );
    }
    if (secondaryValidated.status !== 0) {
      return result(
        'skipped',
        'Independent resolver status does not permit DNSSEC AD-bit comparison.',
      );
    }
    if (
      primaryValidated.authenticatedData !==
      secondaryValidated.authenticatedData
    ) {
      return result(
        'warn',
        'Independent resolvers disagree on the DNSSEC AD bit; investigate validation policy.',
      );
    }
    if (
      !primaryValidated.authenticatedData &&
      !secondaryValidated.authenticatedData
    ) {
      return result(
        'skipped',
        'Neither resolver reported authenticated DNSSEC data; DNSSEC is not established.',
      );
    }
    return result(
      'pass',
      'Both independent resolvers agree that validated DNSSEC data is available.',
    );
  },
};

export default defineCheck(check, ['dnssec-records']);

function wire(response: DnsResponse) {
  if (response.transport !== 'wire') {
    throw new Error('Resolver did not return a wire DNS response');
  }
  return parseWireMessage(response.message);
}

function result(status: Finding['status'], detail: string): Finding {
  return {
    checkId: 'dnssec-chain-broken',
    status,
    observed: null,
    expected: null,
    detail,
  };
}
