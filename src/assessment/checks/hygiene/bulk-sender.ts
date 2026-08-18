import { defineCheck } from '../../registry';
import { narrowAssessmentContext } from '../../context';
import { tagValues, txtRecords } from '../bimi/shared';

const CHECK_ID = 'hygiene-bulk-sender';

const plugin = defineCheck(
  {
    id: 'hygiene-bulk-sender',
    category: 'hygiene',
    severity: 'warn',
    title: 'Bulk-sender mandates',
    rationale:
      'Large senders must meet externally enforced authentication and delivery requirements.',
    remediation:
      'Resolve every failed checklist item and verify receiver-only evidence separately.',
    async run(value) {
      const context = narrowAssessmentContext(value);
      const spfResponse = await context.resolver.query(context.domain, 'TXT');
      const spfRecords = txtRecords(spfResponse).filter((record) =>
        /^v=spf1(?:\s|$)/i.test(record.trim()),
      );
      const spf = spfRecords.length === 1 ? 'pass' : 'fail';

      let dkim: 'pass' | 'fail' | 'not-assessable' = 'not-assessable';
      if (
        context.knownDkimSelectors !== undefined &&
        context.knownDkimSelectors.length > 0
      ) {
        dkim = 'fail';
        for (const selector of context.knownDkimSelectors) {
          const dkimResponse = await context.resolver.query(
            `${selector}._domainkey.${context.domain}`,
            'TXT',
          );
          const keys = txtRecords(dkimResponse).filter((record) =>
            /^\s*v\s*=\s*DKIM1(?:\s*;|\s*$)/i.test(record),
          );
          if (keys.length === 1) {
            dkim = 'pass';
            break;
          }
        }
      }

      const dmarcResponse = await context.resolver.query(
        `_dmarc.${context.domain}`,
        'TXT',
      );
      const dmarcRecords = txtRecords(dmarcResponse).filter((record) =>
        /^v=DMARC1(?:\s*;|\s*$)/i.test(record.trim()),
      );
      const dmarcTags =
        dmarcRecords.length === 1 ? tagValues(dmarcRecords[0] ?? '') : null;
      const dmarcPolicy = dmarcTags?.get('p');
      const dmarc =
        dmarcTags?.get('v') === 'DMARC1' &&
        (dmarcPolicy === 'none' ||
          dmarcPolicy === 'quarantine' ||
          dmarcPolicy === 'reject')
          ? 'pass'
          : 'fail';

      const detail = [
        `SPF: ${spf}${spf === 'pass' ? '; one record is published' : '; one valid record was not found'}.`,
        dkim === 'not-assessable'
          ? 'DKIM: not-assessable; no known selectors were supplied.'
          : `DKIM: ${dkim}${dkim === 'pass' ? '; a key is published' : '; no key was found at the supplied selectors'}.`,
        `DMARC: ${dmarc}${dmarc === 'pass' ? `; policy p=${dmarcPolicy ?? 'unknown'} is published` : '; one valid policy record was not found'}.`,
        'From alignment: not-assessable; requires message or aggregate-report evidence.',
        'One-click unsubscribe: not-assessable; requires message headers from bulk mail.',
        'PTR: not-assessable; requires observed sending IP addresses and forward-confirmation evidence.',
        'TLS delivery: not-assessable; requires passive delivery-report evidence.',
        'Spam rate: not-assessable; requires receiver postmaster data. The published ceiling is below 0.30%, with a below-0.10% operational target in one numeric profile.',
        'Mandate scope: two numeric-volume profiles apply above 5,000 messages/day to their respective consumer-mailbox audiences; a separate bulk profile publishes no numeric daily-volume threshold.',
        'Regulatory mapping: no direct email-authentication mandate is claimed; two commonly cited regimes do not name these protocols.',
        context.reportVolume === undefined
          ? 'Domain volume: not-assessable; no daily receiver-scoped volume was supplied.'
          : context.reportVolume > 5_000
            ? 'Domain volume: Supplied total exceeds 5,000/day; applicability to each numeric profile remains not-assessable without per-audience volume.'
            : 'Domain volume: Supplied total does not exceed 5,000/day; numeric profiles are not shown in scope, while the no-threshold profile may still apply.',
      ].join(' ');

      return {
        checkId: CHECK_ID,
        status:
          spf === 'fail' || dkim === 'fail' || dmarc === 'fail'
            ? 'fail'
            : 'skipped',
        observed: `Bulk-sender checklist for ${context.domain}`,
        expected:
          'Every assessable mandate passes; unavailable delivery and receiver evidence remains not-assessable',
        detail,
      };
    },
  },
  ['spf-record', 'dmarc-policy'],
);

export default plugin;
