import { createElement as h, type ReactElement } from 'react';

// @ts-expect-error -- Client design-system components are authored in JSX.
import { EmptyState, Panel, StatCard } from '../../client/design-system.jsx';
import type { TlsRptAnalytics } from './analytics-model';

export interface TlsRptAnalyticsViewProps {
  readonly analytics: TlsRptAnalytics;
}

export function TlsRptAnalyticsView({
  analytics,
}: TlsRptAnalyticsViewProps): ReactElement {
  if (analytics.timeSeries.length === 0) {
    return h(
      EmptyState,
      { title: 'No TLS delivery reports were received in this range' },
      h(
        'p',
        null,
        'Coverage is voluntary. Missing coverage is not evidence that delivery succeeded.',
      ),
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
      h(StatCard, {
        label: 'Successful sessions',
        value: formatCount(analytics.totals.successfulSessions),
      }),
      h(StatCard, {
        label: 'Failed sessions',
        value: formatCount(analytics.totals.failedSessions),
        tone: analytics.totals.failedSessions > 0 ? 'ember' : 'neutral',
      }),
      h(StatCard, {
        label: 'Reporting senders',
        value: formatCount(analytics.reporters.length),
      }),
    ),
    h(
      Panel,
      {
        variant: 'flush',
        className: 'state-section',
        'aria-labelledby': 'tls-over-time-heading',
      },
      h(
        'h2',
        {
          id: 'tls-over-time-heading',
          style: { padding: '1.1rem 1.25rem 0' },
        },
        'Policy-wide submitted sessions over time',
      ),
      h(
        'p',
        {
          role: 'note',
          style: { padding: '0 1.25rem', color: 'var(--color-ink-faint)' },
        },
        'Successful and failed session totals are reported for the policy as a whole and cannot be attributed to an individual MX host. Policy MX targets describe the policy that was evaluated, not where a session landed.',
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
                  key: `${String(point.periodStart)}:${String(point.periodEnd)}:${point.policyMxTargets.join(',')}`,
                },
                h(
                  'th',
                  { scope: 'row' },
                  formatPeriod(point.periodStart, point.periodEnd),
                ),
                h(
                  'td',
                  null,
                  point.policyMxTargets.length === 0
                    ? 'Not reported'
                    : point.policyMxTargets.join(', '),
                ),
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
      Panel,
      {
        variant: 'flush',
        className: 'state-section',
        'aria-labelledby': 'tls-failures-heading',
      },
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
      Panel,
      {
        className: 'state-section',
        'aria-labelledby': 'tls-failing-mx-heading',
      },
      h('h2', { id: 'tls-failing-mx-heading' }, 'Failing MX hosts'),
      h(
        'p',
        { role: 'note', className: 'muted' },
        'MX host rankings use failure details only. Successful sessions are never allocated to these hosts.',
      ),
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
      Panel,
      {
        className: 'state-section',
        'aria-labelledby': 'tls-certificate-health-heading',
      },
      h(
        'h2',
        { id: 'tls-certificate-health-heading' },
        'Certificate health by MX host',
      ),
      analytics.failingMxHosts.length === 0
        ? h(
            'p',
            { className: 'muted' },
            'No MX-host certificate evidence is available in this reporting range.',
          )
        : h(
            'ul',
            { className: 'certificate-health-list' },
            analytics.failingMxHosts.map((host) =>
              h(
                'li',
                { key: host.mxHost },
                h('code', null, host.mxHost),
                h(
                  'span',
                  { className: 'status-pill status-pill-neutral' },
                  'Inconclusive',
                ),
                h(
                  'span',
                  { className: 'status-pill status-pill-info' },
                  'Observed',
                ),
                h(
                  'span',
                  null,
                  ' TLS-RPT failure detail identifies this MX host, but the available aggregate does not safely join a certificate result type to it.',
                ),
              ),
            ),
          ),
    ),
    h(
      Panel,
      {
        variant: 'flush',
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
    h(
      Panel,
      {
        className: 'state-section',
        'aria-labelledby': 'tls-certificate-limits-heading',
      },
      h(
        'h2',
        { id: 'tls-certificate-limits-heading' },
        'Certificate health limitations',
      ),
      h(
        'ul',
        null,
        h(
          'li',
          null,
          'Certificate health is based on passive TLS-RPT observations unless an external SMTP probe is configured.',
        ),
        h(
          'li',
          null,
          'TLS-RPT reporting is best-effort, so silence is not evidence of healthy delivery.',
        ),
        h(
          'li',
          null,
          'A probe is point-in-time evidence and cannot prove trust across every sender’s trust store.',
        ),
        h(
          'li',
          null,
          'Some TLS reports omit the MX hostname, so those observations cannot be assigned to per-host history.',
        ),
      ),
    ),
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
