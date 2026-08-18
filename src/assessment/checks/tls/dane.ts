import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Check, Finding } from '../../../shared/types';

import { jsonQuery, parseMxRecords, records } from '../mx/dns';

interface TlsaRecord {
  readonly usage: number;
  readonly selector: number;
  readonly matchingType: number;
  readonly associationData: string;
}

const check: Check = {
  id: 'tls-dane',
  category: 'tls',
  severity: 'critical',
  title: 'SMTP DANE TLSA structure',
  rationale:
    'DANE is usable only when every MX route has DNSSEC-validated TLSA records with sound certificate associations.',
  remediation:
    'Publish DNSSEC-validated TLSA records for every MX host, preferably DANE-EE(3) SPKI(1) SHA2-256(1).',
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    const mxResponse = await jsonQuery(context, context.domain, 'MX', true);
    if (mxResponse.Status !== 0) {
      return result(
        'skipped',
        'MX DNS response is not assessable for DANE. Live certificate matching cannot be performed from this runtime.',
      );
    }
    const mxHosts = parseMxRecords(mxResponse)
      .map((record) => record.host)
      .filter((host) => host !== '');
    if (mxHosts.length === 0) {
      return result(
        'skipped',
        'No ordinary MX host is available for SMTP TLSA lookup. Live certificate matching cannot be performed from this runtime.',
      );
    }
    const findings: string[] = [];
    let tlsaHosts = 0;
    let hasUnsignedTlsa = false;
    let invalid = false;
    let nonRecommended = false;
    for (const host of mxHosts) {
      const response = await jsonQuery(
        context,
        `_25._tcp.${host}`,
        'TLSA',
        true,
      );
      if (response.Status !== 0) {
        return result(
          'skipped',
          `TLSA lookup for ${host} was not assessable. Live certificate matching cannot be performed from this runtime.`,
        );
      }
      const rawTlsa = records(response, 52);
      const tlsa = rawTlsa
        .map((record) => parseTlsa(record.data))
        .filter((record): record is TlsaRecord => record !== null);
      if (rawTlsa.length === 0) {
        continue;
      }
      tlsaHosts += 1;
      if (tlsa.length !== rawTlsa.length) {
        invalid = true;
      }
      if (response.AD !== true || mxResponse.AD !== true) {
        hasUnsignedTlsa = true;
      }
      for (const record of tlsa) {
        if (
          record.usage < 0 ||
          record.usage > 3 ||
          record.selector < 0 ||
          record.selector > 1 ||
          record.matchingType < 0 ||
          record.matchingType > 2 ||
          record.associationData === '' ||
          !/^[0-9a-f]+$/i.test(record.associationData)
        ) {
          invalid = true;
        }
        if (
          record.usage !== 3 ||
          record.selector !== 1 ||
          record.matchingType !== 1
        ) {
          nonRecommended = true;
        }
      }
    }
    if (tlsaHosts === 0) {
      return result(
        'info',
        'No TLSA records were found; DANE is not deployed. Live certificate matching cannot be performed from this runtime.',
      );
    }
    if (hasUnsignedTlsa) {
      return result(
        'fail',
        'TLSA records are present without DNSSEC validation of the MX/TLSA chain, so they are decorative. Live certificate matching cannot be performed from this runtime.',
      );
    }
    if (invalid) {
      return result(
        'fail',
        'At least one TLSA record has an invalid usage, selector, matching type, or certificate association. Live certificate matching cannot be performed from this runtime.',
      );
    }
    if (tlsaHosts !== mxHosts.length) {
      return result(
        'warn',
        'TLSA coverage is partial across MX hosts. Live certificate matching cannot be performed from this runtime.',
      );
    }
    if (nonRecommended) {
      return result(
        'warn',
        'TLSA is deployed but not all records use recommended DANE-EE(3) SPKI(1) SHA2-256(1). Live certificate matching cannot be performed from this runtime.',
      );
    }
    findings.push(
      'All MX hosts have recommended, DNSSEC-validated TLSA records.',
    );
    findings.push(
      'Live certificate matching cannot be performed from this runtime.',
    );
    return result('pass', findings.join(' '));
  },
};

export default defineCheck(check, ['mx-hygiene', 'dnssec-records']);

function parseTlsa(value: string): TlsaRecord | null {
  const match = /^(\d+)\s+(\d+)\s+(\d+)\s+([0-9a-f]+)$/i.exec(value.trim());
  if (match === null) {
    return null;
  }
  const usage = Number(match[1]);
  const selector = Number(match[2]);
  const matchingType = Number(match[3]);
  const associationData = match[4];
  if (
    !Number.isSafeInteger(usage) ||
    !Number.isSafeInteger(selector) ||
    !Number.isSafeInteger(matchingType) ||
    associationData === undefined
  ) {
    return null;
  }
  return { usage, selector, matchingType, associationData };
}

function result(status: Finding['status'], detail: string): Finding {
  return {
    checkId: 'tls-dane',
    status,
    observed: null,
    expected: null,
    detail,
  };
}
