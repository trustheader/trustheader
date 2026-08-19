import {
  Activity,
  Clock3,
  Network,
  Server,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';

import {
  Button,
  EmptyState,
  Panel,
  StatCard,
  StatusPill,
} from '../../client/design-system.jsx';

const attentionPresentation = {
  'action-needed': {
    label: 'Action needed',
    tone: 'ember',
    Icon: ShieldAlert,
  },
  'could-not-check': {
    label: 'Could not check',
    tone: 'warn',
    Icon: TriangleAlert,
  },
  stale: { label: 'Stale', tone: 'warn', Icon: Clock3 },
  unchecked: { label: 'Not checked', tone: 'neutral', Icon: Clock3 },
};

const unknownAttentionPresentation = {
  label: 'Unknown state',
  tone: 'neutral',
  Icon: Clock3,
};

export default function Overview({ overview }) {
  if (overview.monitoredDomains === 0) return <FirstRunOverview />;
  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">Monitoring</p>
        <h1>Overview</h1>
        <p>
          Current stored posture and observed mail activity across{' '}
          {overview.monitoredDomains} monitored{' '}
          {overview.monitoredDomains === 1 ? 'domain' : 'domains'}.
        </p>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
          gap: '1rem',
          marginBottom: '1.75rem',
        }}
      >
        <StatCard label="Domains monitored" value={overview.monitoredDomains} />
        <StatCard
          label="Messages observed (30d)"
          value={formatInteger(overview.messageVolume)}
        />
        <StatCard
          label="Aligned pass rate (30d)"
          value={
            overview.alignedPassRate === null
              ? 'Unavailable'
              : `${formatPercent(overview.alignedPassRate)}%`
          }
        />
        <StatCard
          label="Sending sources (30d)"
          value={formatInteger(overview.sendingSources)}
        />
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
          gap: '1.5rem',
          alignItems: 'start',
        }}
      >
        <AttentionPanel items={overview.attention} />
        <ActivityPanel items={overview.recentActivity} />
      </div>
    </>
  );
}

export function FirstRunOverview() {
  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">First run</p>
        <h1>Start by adding a monitored domain</h1>
        <p>
          Publishing the required DNS records is the point at which reporting
          can begin. Until then, an empty dashboard is expected.
        </p>
      </div>
      <Panel style={{ maxWidth: '40rem', padding: '1.75rem' }}>
        <h2>Set up reporting</h2>
        <ol style={{ lineHeight: 1.6 }}>
          <li>Add a monitored domain and choose its ingest mode.</li>
          <li>Publish the exact generated DNS records.</li>
          <li>Wait for receivers to send their first reports.</li>
        </ol>
        <Button as="a" href="/domains/new">
          Add a monitored domain
        </Button>
      </Panel>
    </>
  );
}

function AttentionPanel({ items }) {
  return (
    <Panel variant="flush" aria-labelledby="attention-heading">
      <h2 id="attention-heading" style={panelHeadingStyle}>
        Domains needing attention
      </h2>
      {items.length === 0 ? (
        <EmptyState title="No stored domain-health findings">
          Every current stored snapshot is verified. This does not claim that an
          unchecked or stale result is healthy.
        </EmptyState>
      ) : (
        <ul style={listStyle}>
          {items.map((item) => (
            <AttentionRow item={item} key={item.policyDomain} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function AttentionRow({ item }) {
  const presentation =
    attentionPresentation[item.state] ?? unknownAttentionPresentation;
  const Icon = presentation.Icon;
  return (
    <li style={rowStyle}>
      <Icon aria-hidden="true" size={18} />
      <a href={item.href} style={{ minWidth: 0, flex: 1, color: 'inherit' }}>
        <strong style={{ display: 'block' }}>{item.policyDomain}</strong>
        <span style={{ display: 'block', color: 'var(--color-ink-faint)' }}>
          {attentionDetail(item)}
        </span>
      </a>
      <StatusPill tone={presentation.tone}>{presentation.label}</StatusPill>
    </li>
  );
}

function ActivityPanel({ items }) {
  return (
    <Panel variant="flush" aria-labelledby="activity-heading">
      <h2 id="activity-heading" style={panelHeadingStyle}>
        Recent activity
      </h2>
      {items.length === 0 ? (
        <EmptyState title="No persisted activity yet">
          Assessments and alert events will appear here after they are stored.
        </EmptyState>
      ) : (
        <ul style={listStyle}>
          {items.map((item) => {
            const Icon = item.kind === 'assessment' ? ShieldCheck : Activity;
            return (
              <li style={rowStyle} key={item.id}>
                <Icon aria-hidden="true" size={18} />
                <a
                  href={item.href}
                  style={{ minWidth: 0, flex: 1, color: 'inherit' }}
                >
                  <strong style={{ display: 'block' }}>{item.title}</strong>
                  <span
                    style={{
                      display: 'block',
                      color: 'var(--color-ink-faint)',
                    }}
                  >
                    {item.detail}
                  </span>
                </a>
                <time dateTime={item.occurredAt}>
                  {formatDate(item.occurredAt)}
                </time>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function attentionDetail(item) {
  if (item.state === 'unchecked') return 'No stored DNS snapshot yet.';
  const counts = [];
  if (item.actionNeededCount > 0) {
    counts.push(
      `${item.actionNeededCount} record${item.actionNeededCount === 1 ? '' : 's'} need action`,
    );
  }
  if (item.uncheckedCount > 0) {
    counts.push(
      `${item.uncheckedCount} record${item.uncheckedCount === 1 ? '' : 's'} could not be checked`,
    );
  }
  if (item.stale) counts.push(`Last checked ${formatDate(item.observedAt)}`);
  return counts.length === 0
    ? 'Stored status needs review.'
    : counts.join(' · ');
}

function formatInteger(value) {
  return Number(value).toLocaleString('en-GB');
}

function formatPercent(value) {
  return Number(value).toLocaleString('en-GB', { maximumFractionDigits: 1 });
}

function formatDate(value) {
  if (value === null) return 'Unavailable';
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? 'Unavailable'
    : `${new Intl.DateTimeFormat('en-GB', {
        dateStyle: 'short',
        timeStyle: 'medium',
        timeZone: 'UTC',
      }).format(date)} UTC`;
}

const panelHeadingStyle = {
  padding: '1.1rem 1.25rem .75rem',
  margin: 0,
  fontSize: '1rem',
};

const listStyle = { listStyle: 'none', margin: 0, padding: 0 };
const rowStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '.875rem',
  padding: '.875rem 1.25rem',
  borderTop: '1px solid var(--color-border)',
  fontSize: '.8125rem',
};
