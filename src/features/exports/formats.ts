import { scopeLabel } from './cadence';
import type { ExportDomainPosture, ExportSnapshot } from './types';

export function renderTechnicalReport(snapshot: ExportSnapshot): string {
  const scope = scopeLabel(snapshot.scope);
  const { totals } = snapshot;
  const lines = [
    '# Technical DMARC report',
    '',
    `Scope: ${scope}`,
    `Period: ${snapshot.period.start} through ${snapshot.period.end}`,
    `Generated: ${snapshot.generatedAt}`,
    '',
    '## Measured totals',
    '',
    `- Messages: ${integerOrUnavailable(totals.messageCount)}`,
    `- Aligned messages: ${integerOrUnavailable(totals.alignedMessageCount)}`,
    `- Failed messages: ${integerOrUnavailable(totals.failedMessageCount)}`,
    `- Reports: ${integerOrUnavailable(totals.reportCount)}`,
    `- Domains: ${String(totals.domainsChecked)} of ${String(totals.domainsTotal)} checked`,
    '',
    '## Domain detail',
    '',
  ];

  if (snapshot.domains.length === 0) {
    lines.push('No domain detail was available for this period.', '');
  } else {
    for (const domain of snapshot.domains) {
      lines.push(
        `### ${domain.policyDomain}`,
        '',
        `- Posture: ${postureLabel(domain.posture)}`,
        `- Messages: ${integerOrUnavailable(domain.messageCount)}`,
        `- Aligned pass rate: ${percentageOrUnavailable(domain.alignedPassRate)}`,
        `- Reports: ${integerOrUnavailable(domain.reportCount)}`,
        `- Assessment score: ${scoreOrUnavailable(domain.assessmentScore, domain.assessmentGrade)}`,
        `- Critical findings: ${String(domain.criticalFindings)}`,
        `- Warning findings: ${String(domain.warningFindings)}`,
        `- Detail: ${domain.detail ?? 'No additional detail was recorded.'}`,
        '',
      );
    }
  }

  lines.push('## Findings', '');
  if (snapshot.findings.length === 0) {
    lines.push('No findings were recorded for this period.', '');
  } else {
    for (const finding of snapshot.findings) {
      lines.push(
        `- [${finding.status}/${finding.severity}] ${finding.title}${
          finding.policyDomain === null ? '' : ` (${finding.policyDomain})`
        }${finding.detail === null ? '' : `: ${finding.detail}`}`,
      );
    }
    lines.push('');
  }

  lines.push('## Changes and notable movement', '');
  if (snapshot.changes.length === 0) {
    lines.push('No changes were recorded for this period.', '');
  } else {
    for (const change of snapshot.changes) {
      lines.push(
        `- ${change.at}${
          change.policyDomain === null ? '' : ` (${change.policyDomain})`
        }: ${change.description}`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## Interpretation notes',
    '',
    '- Counts describe observed report data for this tenant and period.',
    '- A skipped, stale, unchecked, or unavailable check is not treated as a pass.',
    '- This report does not infer missing data as a pass.',
  );
  return `${lines.join('\n')}\n`;
}

export function renderStakeholderSummary(snapshot: ExportSnapshot): string {
  const posture = stakeholderPosture(snapshot);
  const domains = snapshot.domains
    .map(
      (domain) =>
        `- ${domain.policyDomain}: ${postureLabel(domain.posture)} — ${
          domain.detail ?? stakeholderDomainDetail(domain.posture)
        }`,
    )
    .join('\n');
  const next = nextAction(snapshot);
  return (
    [
      '# DMARC posture summary',
      '',
      `Scope: ${scopeLabel(snapshot.scope)}`,
      `Period: ${snapshot.period.start} through ${snapshot.period.end}`,
      '',
      `Overall: ${posture}`,
      '',
      'What changed:',
      ...(snapshot.changes.length === 0
        ? ['- No notable movement was recorded.']
        : snapshot.changes.map(
            (change) =>
              `- ${change.policyDomain ?? 'All monitored domains'}: ${change.description}`,
          )),
      '',
      'Domains:',
      ...(domains === ''
        ? ['- No domain result was available.']
        : domains.split('\n')),
      '',
      'What to do next:',
      `- ${next}`,
      '',
      'No conclusion is drawn where data was unavailable.',
    ].join('\n') + '\n'
  );
}

function stakeholderPosture(snapshot: ExportSnapshot): string {
  if (snapshot.domains.length === 0) return 'Could not check';
  if (snapshot.domains.some(({ posture }) => posture === 'action-needed')) {
    return 'Action needed';
  }
  if (
    snapshot.domains.some(
      ({ posture }) => posture === 'could-not-check' || posture === 'unchecked',
    )
  ) {
    return 'Could not check';
  }
  if (snapshot.domains.some(({ posture }) => posture === 'stale')) {
    return 'Needs attention';
  }
  return 'Looking good';
}

function nextAction(snapshot: ExportSnapshot): string {
  const critical = snapshot.findings.find(
    ({ severity, status }) => severity === 'critical' && status !== 'pass',
  );
  if (critical !== undefined) return `Review ${critical.title}.`;
  if (snapshot.domains.some(({ posture }) => posture === 'action-needed')) {
    return 'Review the domain findings in the protected dashboard.';
  }
  if (snapshot.domains.some(({ posture }) => posture === 'could-not-check')) {
    return 'Run the checks again when the unavailable data source is reachable.';
  }
  return 'Continue monitoring the next reporting period.';
}

function stakeholderDomainDetail(posture: ExportDomainPosture): string {
  switch (posture) {
    case 'healthy':
      return 'No action was identified.';
    case 'action-needed':
      return 'One or more findings need review.';
    case 'could-not-check':
      return 'Some checks could not complete.';
    case 'stale':
      return 'The latest check is older than expected.';
    case 'unchecked':
      return 'No check result is available yet.';
  }
}

function postureLabel(posture: ExportDomainPosture): string {
  switch (posture) {
    case 'healthy':
      return 'Healthy';
    case 'action-needed':
      return 'Action needed';
    case 'could-not-check':
      return 'Could not check';
    case 'stale':
      return 'Stale';
    case 'unchecked':
      return 'Unchecked';
  }
}

function integerOrUnavailable(value: number | null): string {
  return value === null ? 'Unavailable' : String(value);
}

function percentageOrUnavailable(value: number | null): string {
  return value === null
    ? 'Unavailable'
    : `${String(Math.round(value * 10000) / 100)}%`;
}

function scoreOrUnavailable(
  score: number | null,
  grade: string | null,
): string {
  if (score === null) return 'Unavailable';
  return `${String(score)}${grade === null ? '' : ` (${grade})`}`;
}
