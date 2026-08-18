import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Check, Finding } from '../../../shared/types';
import type { DnsResponse } from '../../../shared/resolver';

import {
  parseDnskey,
  parseNsec3,
  parseNsec3Param,
  parseWireMessage,
  rsaKeySize,
} from './wire';

const check: Check = {
  id: 'dnssec-algorithm',
  category: 'dnssec',
  severity: 'warn',
  title: 'DNSSEC algorithm and denial-of-existence hygiene',
  rationale:
    'Deprecated DNSSEC algorithms and stale NSEC3 settings reduce cryptographic and operational safety.',
  remediation:
    'Replace algorithms 5 or 7, use adequately sized RSA keys, and set NSEC3 iterations to 0 as RFC 9276 now requires.',
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    const dnskeys = wire(await query(context, context.domain, 'DNSKEY'));
    const nsec = wire(await query(context, context.domain, 'NSEC'));
    const nsec3 = wire(await query(context, context.domain, 'NSEC3'));
    const nsec3params = wire(
      await query(context, context.domain, 'NSEC3PARAM'),
    );
    const keys = dnskeys.records
      .map(parseDnskey)
      .filter((key): key is NonNullable<typeof key> => key !== null);
    if (keys.length === 0) {
      return result(
        'skipped',
        'No DNSKEY records are available; DNSSEC algorithm grading is not assessable.',
      );
    }
    const deprecated = keys.filter(
      (key) => key.algorithm === 5 || key.algorithm === 7,
    );
    if (deprecated.length > 0) {
      return result(
        'warn',
        'DNSSEC algorithms 5 or 7 are deprecated by RFC 9905.',
      );
    }
    const weakRsa = keys
      .map(rsaKeySize)
      .some((size) => size !== null && size < 2048);
    if (weakRsa) {
      return result('warn', 'An RSA DNSKEY is shorter than 2048 bits.');
    }
    const nsec3Records = [...nsec3.records, ...nsec3params.records]
      .map((record) => parseNsec3(record) ?? parseNsec3Param(record))
      .filter(
        (record): record is NonNullable<typeof record> => record !== null,
      );
    if (nsec3Records.length > 0) {
      const nonZeroIterations = nsec3Records.some(
        (record) => record.iterations !== 0,
      );
      const emptySalt = nsec3Records.some((record) => record.salt.length === 0);
      if (nonZeroIterations) {
        return result(
          'warn',
          'NSEC3 iterations are non-zero; RFC 9276 supersedes older guidance and requires 0.',
        );
      }
      return result(
        'info',
        `NSEC3 limits direct zone walking; salt is ${emptySalt ? 'empty, as current guidance permits' : 'present'}.`,
      );
    }
    if (nsec.records.some((record) => record.type === 47)) {
      return result(
        'info',
        'NSEC permits zone walking; this is an information-disclosure property, not a vulnerability.',
      );
    }
    return result(
      'info',
      'No NSEC or NSEC3 denial-of-existence record was returned for inspection.',
    );
  },
};

export default defineCheck(check, ['dnssec-records']);

async function query(
  context: ReturnType<typeof narrowAssessmentContext>,
  name: string,
  type: 'DNSKEY' | 'NSEC' | 'NSEC3' | 'NSEC3PARAM',
): Promise<DnsResponse> {
  return context.resolver.query(name, type, {
    dnssec: true,
    transport: 'wire',
  });
}

function wire(response: DnsResponse) {
  if (response.transport !== 'wire') {
    throw new Error('Resolver did not return a wire DNS response');
  }
  return parseWireMessage(response.message);
}

function result(status: Finding['status'], detail: string): Finding {
  return {
    checkId: 'dnssec-algorithm',
    status,
    observed: null,
    expected: null,
    detail,
  };
}
