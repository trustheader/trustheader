import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Check, Finding } from '../../../shared/types';

import { lookupTxt } from '../dmarc/dns';
import { jsonQuery, parseMxRecords } from './dns';

const check: Check = {
  id: 'mx-null',
  category: 'mx',
  severity: 'critical',
  title: 'Null MX and parked-domain hardening',
  rationale:
    'A domain that neither sends nor receives mail needs explicit DNS posture to resist spoofing.',
  remediation:
    'For a non-sending domain, publish only null MX, a DMARC p=reject policy, and an SPF -all policy.',
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    if (context.reportVolume === undefined) {
      return result(
        'skipped',
        'Report-volume evidence is required before parked-domain posture can be assessed.',
      );
    }
    const mx = parseMxRecords(await jsonQuery(context, context.domain, 'MX'));
    const nullMx = mx.filter(
      (record) => record.preference === 0 && record.host === '',
    );
    if (mx.some((record) => record.host === '') && nullMx.length === 0) {
      return result('fail', 'A null MX must use preference 0 under RFC 7505.');
    }
    if (nullMx.length > 0 && mx.length !== 1) {
      return result(
        'fail',
        'Null MX is present alongside other MX records, violating RFC 7505.',
      );
    }
    if (context.intentionallyNonSending === true && context.reportVolume > 0) {
      return result(
        'fail',
        'A domain marked non-sending has observed report volume; investigate immediately.',
      );
    }
    if (context.reportVolume > 0) {
      return result(
        'info',
        'Observed report volume indicates this is not currently a parked domain.',
      );
    }

    const [spf, dmarc] = await Promise.all([
      lookupTxt(context.resolver, context.domain),
      lookupTxt(context.resolver, `_dmarc.${context.domain}`),
    ]);
    const hasSpfAll = spf.records.some((record) =>
      /^v=spf1\b.*(?:\s|^)-all(?:\s|$)/i.test(record),
    );
    const hasRejectDmarc = dmarc.records.some((record) =>
      /^v=DMARC1\b.*\bp\s*=\s*reject\b/i.test(record),
    );
    if (nullMx.length === 1 && hasSpfAll && hasRejectDmarc) {
      return result(
        'pass',
        'Null MX, SPF -all, and DMARC p=reject protect a no-mail domain.',
      );
    }
    const missing = [
      nullMx.length === 1 ? null : 'an exclusive null MX',
      hasSpfAll ? null : 'SPF -all',
      hasRejectDmarc ? null : 'DMARC p=reject',
    ].filter((item): item is string => item !== null);
    return result('warn', `No-mail posture needs ${missing.join(', ')}.`);
  },
};

export default defineCheck(check, ['mx-hygiene']);

function result(status: Finding['status'], detail: string): Finding {
  return {
    checkId: 'mx-null',
    status,
    observed: null,
    expected: null,
    detail,
  };
}
