import { createElement as h, type ReactElement } from 'react';

import type { TlsRptAnalytics } from './analytics-model';

export interface TlsRptAnalyticsViewProps {
  readonly analytics: TlsRptAnalytics;
}

export function TlsRptAnalyticsView({
  analytics,
}: TlsRptAnalyticsViewProps): ReactElement {
  if (analytics.timeSeries.length === 0) {
    return h(
      'section',
      { className: 'empty-state', 'aria-labelledby': 'tls-rpt-heading' },
      h('h1', { id: 'tls-rpt-heading' }, 'Reported TLS delivery'),
      h('p', null, 'No TLS delivery reports were received in this range.'),
      h('p', null, 'Missing coverage is not evidence that delivery succeeded.'),
      h(
        'p',
        null,
        'Public TLS-RPT submissions are not sender-verified and may be forged.',
      ),
    );
  }

  return h(
    'article',
    { className: 'tls-rpt-analytics', 'aria-labelledby': 'tls-rpt-heading' },
    h(
      'header',
      { className: 'page-heading' },
      h('p', { className: 'eyebrow' }, 'TLS reporting'),
      h('h1', { id: 'tls-rpt-heading' }, 'Reported TLS delivery'),
      h(
        'p',
        null,
        `For ${analytics.policyDomain}, this summarizes what public TLS-RPT submissions claim about delivery; it is not a synthetic probe. Public TLS-RPT submissions are not sender-verified and may be forged.`,
      ),
    ),
    h(
      'section',
      { className: 'state-grid', 'aria-label': 'TLS delivery totals' },
      metric(
        'Successful sessions',
        formatCount(analytics.totals.successfulSessions),
        'state-waiting',
      ),
      metric(
        'Failed sessions',
        formatCount(analytics.totals.failedSessions),
        'state-problem',
      ),
      metric('Reporting senders', formatCount(analytics.reporters.length)),
    ),
    h(
      'section',
      {
        className: 'state-section',
        'aria-labelledby': 'tls-over-time-heading',
      },
      h(
        'h2',
        { id: 'tls-over-time-heading' },
        'Policy-wide submitted sessions over time',
      ),
      h(
        'div',
        {
          className: 'table-scroll',
          tabIndex: 0,
          'aria-label': 'Scrollable TLS delivery results',
        },
        h(
          'table',
          null,
          h(
            'caption',
            null,
            'Policy-wide submitted totals by reporting period and policy MX target set',
          ),
          tableHead([
            'Reporting period',
            'Policy MX target set',
            'Successful',
            'Failed',
            'Success rate',
          ]),
          h(
            'tbody',
            null,
            analytics.timeSeries.map((point) =>
              h(
                'tr',
                {
                  key: `${String(point.periodStart)}:${String(point.periodEnd)}:${point.mxHost ?? ''}`,
                },
                h(
                  'th',
                  { scope: 'row' },
                  formatPeriod(point.periodStart, point.periodEnd),
                ),
                h('td', null, point.mxHost ?? 'Not reported'),
                h('td', null, formatCount(point.successfulSessions)),
                h('td', null, formatCount(point.failedSessions)),
                h(
                  'td',
                  null,
                  formatRate(point.successfulSessions, point.failedSessions),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      { className: 'state-section', 'aria-labelledby': 'tls-failures-heading' },
      h('h2', { id: 'tls-failures-heading' }, 'Failure explanations'),
      analytics.failureTypes.length === 0
        ? h(
            'p',
            { className: 'muted' },
            'No failed sessions were described by reporting senders in this range.',
          )
        : h(
            'div',
            { className: 'table-scroll', tabIndex: 0 },
            h(
              'table',
              null,
              h('caption', null, 'Failed sessions by reported result type'),
              tableHead(['Result type', 'Failed sessions', 'What it means']),
              h(
                'tbody',
                null,
                analytics.failureTypes.map((failure) =>
                  h(
                    'tr',
                    { key: failure.resultType },
                    h('th', { scope: 'row' }, failure.resultType),
                    h('td', null, formatCount(failure.failedSessions)),
                    h('td', null, failure.explanation),
                  ),
                ),
              ),
            ),
          ),
    ),
    h(
      'section',
      {
        className: 'state-section',
        'aria-labelledby': 'tls-failing-mx-heading',
      },
      h('h2', { id: 'tls-failing-mx-heading' }, 'Failing MX hosts'),
      analytics.failingMxHosts.length === 0
        ? h(
            'p',
            { className: 'muted' },
            'No reporting sender identified a failing MX host in this range.',
          )
        : h(
            'ol',
            null,
            analytics.failingMxHosts.map((host) =>
              h(
                'li',
                { key: host.mxHost },
                h('strong', null, `${String(host.rank)}. ${host.mxHost}`),
                ` — ${formatCount(host.failedSessions)} failed sessions`,
              ),
            ),
          ),
    ),
    h(
      'section',
      {
        className: 'state-section',
        'aria-labelledby': 'tls-reporters-heading',
      },
      h('h2', { id: 'tls-reporters-heading' }, 'Reporting-sender coverage'),
      h(
        'p',
        { className: 'muted' },
        'A name appearing here means a submission claimed that reporting sender; it does not verify sender identity. Absence means coverage is unknown, not that no delivery occurred.',
      ),
      h(
        'div',
        { className: 'table-scroll', tabIndex: 0 },
        h(
          'table',
          null,
          h('caption', null, 'Senders contributing TLS delivery reports'),
          tableHead([
            'Reporting sender',
            'Reports',
            'Observed period',
            'Successful',
            'Failed',
          ]),
          h(
            'tbody',
            null,
            analytics.reporters.map((reporter) =>
              h(
                'tr',
                { key: reporter.reporter },
                h('th', { scope: 'row' }, reporter.reporter),
                h('td', null, formatCount(reporter.reportCount)),
                h(
                  'td',
                  null,
                  formatPeriod(
                    reporter.firstPeriodStart,
                    reporter.lastPeriodEnd,
                  ),
                ),
                h('td', null, formatCount(reporter.successfulSessions)),
                h('td', null, formatCount(reporter.failedSessions)),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

function metric(label: string, value: string, stateClass = ''): ReactElement {
  return h(
    'section',
    { className: `state-card ${stateClass}`.trim() },
    h('p', { className: 'state-label' }, label),
    h('p', null, h('strong', null, value)),
  );
}

function tableHead(labels: readonly string[]): ReactElement {
  return h(
    'thead',
    null,
    h(
      'tr',
      null,
      labels.map((label) => h('th', { key: label, scope: 'col' }, label)),
    ),
  );
}

function formatCount(value: number): string {
  return new Intl.NumberFormat('en').format(value);
}

function formatPeriod(start: number, end: number): string {
  return `${formatDate(start)}–${formatDate(end)}`;
}

function formatDate(epochSeconds: number): string {
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(new Date(epochSeconds * 1_000));
}

function formatRate(successful: number, failed: number): string {
  const total = successful + failed;
  return total === 0
    ? 'Not available'
    : `${((successful / total) * 100).toFixed(1)}%`;
}
