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
        'Spam rate: not-assessable; requires receiver postmaster data. Google requires Postmaster Tools spam rates below 0.30% and recommends staying below 0.10%; Yahoo requires bulk-sender complaint rates below 0.3%.',
        "Google scope: more than 5,000 messages/day to personal Gmail accounts; this threshold is receiver-scoped, not the domain's total daily volume.",
        'Microsoft scope: more than 5,000 emails/day to Outlook.com consumer addresses at hotmail.com, live.com and outlook.com; this threshold does not describe Exchange Online business recipients.',
        'Yahoo scope: its bulk-sender requirements publish no numeric daily-volume threshold.',
        'Regulatory mapping: no direct email-authentication mandate is claimed; two commonly cited regimes do not name these protocols.',
        context.reportVolume === undefined
          ? 'Domain volume: not-assessable; no daily receiver-scoped volume was supplied.'
          : context.reportVolume > 5_000
            ? 'Domain volume: Supplied total exceeds 5,000/day; Google and Microsoft applicability remains not-assessable without provider-scoped volume.'
            : 'Domain volume: Supplied total does not exceed 5,000/day; Google and Microsoft numeric thresholds are not shown in scope, while Yahoo may still treat the sender as bulk because it publishes no numeric threshold.',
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
