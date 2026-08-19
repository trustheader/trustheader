import type {
  OverviewActivityItem,
  OverviewAlertActivityInput,
  OverviewAssessmentActivityInput,
  OverviewAttentionItem,
  OverviewDomainInput,
  OverviewInput,
  OverviewModel,
  OverviewRollupInput,
} from './model';

export function projectOverview(input: OverviewInput): OverviewModel {
  const rollup = projectRollups(input.rollups);
  input.domains.forEach(validateDomainHealth);
  return Object.freeze({
    monitoredDomains: input.domains.filter((domain) => domain.isActive).length,
    messageVolume: rollup.messageVolume,
    alignedPassRate: rollup.alignedPassRate,
    sendingSources: rollup.sendingSources,
    attention: Object.freeze(
      input.domains
        .filter((domain) => domain.isActive)
        .flatMap(attentionItem)
        .sort(compareAttention),
    ),
    recentActivity: Object.freeze(
      [
        ...input.alerts.map(alertActivity),
        ...input.assessments.flatMap(assessmentActivity),
      ]
        .sort(
          (left, right) =>
            timestampMillis(right.occurredAt, 'overview activity') -
            timestampMillis(left.occurredAt, 'overview activity'),
        )
        .slice(0, 10),
    ),
  });
}

export function projectRollups(rows: readonly OverviewRollupInput[]): {
  readonly messageVolume: number;
  readonly alignedPassRate: number | null;
  readonly sendingSources: number;
} {
  if (rows.length > 5_000) {
    throw new Error('overview rollup row limit exceeded');
  }
  let messageVolume = 0;
  let evaluatedMessages = 0;
  let alignedMessages = 0;
  const sources = new Set<string>();
  for (const row of rows) {
    if (
      !Number.isSafeInteger(row._sample_interval) ||
      row._sample_interval < 1 ||
      !Number.isSafeInteger(row.messageCount) ||
      row.messageCount < 0 ||
      row.sourceIp.trim() === ''
    ) {
      throw new Error('overview rollup row is invalid');
    }
    const weightedMessages = row._sample_interval * row.messageCount;
    if (!Number.isSafeInteger(weightedMessages)) {
      throw new Error('overview weighted message count is unsafe');
    }
    messageVolume += weightedMessages;
    if (!Number.isSafeInteger(messageVolume)) {
      throw new Error('overview message volume is unsafe');
    }
    sources.add(row.sourceIp);

    const dkim = evaluatedResult(row.dkimEvaluated);
    const spf = evaluatedResult(row.spfEvaluated);
    const outcome = alignmentOutcome(dkim, spf);
    if (outcome === 'unknown') continue;
    evaluatedMessages += weightedMessages;
    if (outcome === 'pass') alignedMessages += weightedMessages;
  }
  return Object.freeze({
    messageVolume,
    alignedPassRate:
      evaluatedMessages === 0
        ? null
        : Math.round((alignedMessages / evaluatedMessages) * 10_000) / 100,
    sendingSources: sources.size,
  });
}

function attentionItem(
  domain: OverviewDomainInput,
): readonly OverviewAttentionItem[] {
  const href = `/domains/${encodeURIComponent(domain.domain)}`;
  if (domain.health === null) {
    return [
      Object.freeze({
        policyDomain: domain.domain,
        state: 'unchecked',
        status: 'unchecked',
        stale: false,
        observedAt: null,
        actionNeededCount: 0,
        uncheckedCount: 0,
        href,
      }),
    ];
  }
  const health = domain.health;
  if (
    health.status === 'verified' &&
    !health.isStale &&
    health.actionNeededCount === 0 &&
    health.uncheckedCount === 0
  ) {
    return [];
  }
  const state = health.isStale
    ? 'stale'
    : health.status === 'incomplete'
      ? 'action-needed'
      : health.status === 'unverifiable'
        ? 'could-not-check'
        : health.actionNeededCount > 0
          ? 'action-needed'
          : 'could-not-check';
  return [
    Object.freeze({
      policyDomain: domain.domain,
      state,
      status: health.status,
      stale: health.isStale,
      observedAt: health.observedAt,
      actionNeededCount: health.actionNeededCount,
      uncheckedCount: health.uncheckedCount,
      href,
    }),
  ];
}

const attentionRank = {
  'action-needed': 0,
  'could-not-check': 1,
  stale: 2,
  unchecked: 3,
} as const;

function compareAttention(
  left: OverviewAttentionItem,
  right: OverviewAttentionItem,
): number {
  return (
    attentionRank[left.state] - attentionRank[right.state] ||
    left.policyDomain.localeCompare(right.policyDomain)
  );
}

function alertActivity(
  alert: OverviewAlertActivityInput,
): OverviewActivityItem {
  timestampMillis(alert.createdAt, 'overview activity');
  const domain = alert.policyDomain ?? 'All monitored domains';
  return Object.freeze({
    id: `alert-${String(alert.eventId)}`,
    kind: 'alert',
    title: humanize(alert.eventType),
    detail: alert.detail === null ? domain : `${domain} · ${alert.detail}`,
    occurredAt: alert.createdAt,
    href: '/alerts',
    tone: alert.severity,
  });
}

function assessmentActivity(
  assessment: OverviewAssessmentActivityInput,
): readonly OverviewActivityItem[] {
  if (assessment.finishedAt === null) return [];
  timestampMillis(assessment.finishedAt, 'overview activity');
  const result = assessmentResult(assessment);
  return [
    Object.freeze({
      id: `assessment-${String(assessment.runId)}`,
      kind: 'assessment',
      title: 'Assessment completed',
      detail: `${assessment.policyDomain} · ${result}`,
      occurredAt: assessment.finishedAt,
      href: `/assessments?policyDomain=${encodeURIComponent(assessment.policyDomain)}&runId=${String(assessment.runId)}`,
      tone: assessment.outcome === 'failed' ? 'warn' : 'neutral',
    }),
  ];
}

function assessmentResult(input: OverviewAssessmentActivityInput): string {
  if (input.outcome === 'failed') return 'Failed';
  if (input.score === null) return 'Score unavailable';
  return `${String(input.score)}/100${input.grade === null ? '' : ` · Grade ${input.grade}`}`;
}

function evaluatedResult(value: string): 'pass' | 'fail' | 'unknown' {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'pass') return 'pass';
  if (normalized === 'fail') return 'fail';
  return 'unknown';
}

function alignmentOutcome(
  dkim: 'pass' | 'fail' | 'unknown',
  spf: 'pass' | 'fail' | 'unknown',
): 'pass' | 'fail' | 'unknown' {
  if (dkim === 'pass' || spf === 'pass') return 'pass';
  if (dkim === 'unknown' || spf === 'unknown') return 'unknown';
  return 'fail';
}

function validateDomainHealth(domain: OverviewDomainInput): void {
  if (domain.health === null) return;
  timestampMillis(domain.health.observedAt, 'overview domain health');
}

function timestampMillis(value: string, field: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp))
    throw new Error(`${field} timestamp is invalid`);
  return timestamp;
}

function humanize(value: string): string {
  const words = value.trim().replaceAll(/[-_]+/gu, ' ');
  return words === ''
    ? 'Alert fired'
    : words.charAt(0).toUpperCase() + words.slice(1);
}
