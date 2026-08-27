import { Activity, Clock3, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react";

import {
  Button,
  EmptyState,
  Panel,
  StatCard,
  StatusPill,
  Stepper,
} from "../../client/design-system.jsx";
import { formatOperatorTimestamp, Timestamp } from "../../client/presentation.jsx";

const attentionPresentation = {
  "action-needed": {
    label: "Action needed",
    tone: "ember",
    Icon: ShieldAlert,
  },
  "could-not-check": {
    label: "Could not check",
    tone: "warn",
    Icon: TriangleAlert,
  },
  stale: { label: "Stale", tone: "warn", Icon: Clock3 },
  unchecked: { label: "Not checked", tone: "neutral", Icon: Clock3 },
};

const unknownAttentionPresentation = {
  label: "Unknown state",
  tone: "neutral",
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
          Current stored posture and observed mail activity across {overview.monitoredDomains}{" "}
          monitored {overview.monitoredDomains === 1 ? "domain" : "domains"}.
        </p>
      </div>

      <section aria-label="Overview statistics" className="overview-statistics-grid">
        <StatCard label="Domains monitored" value={overview.monitoredDomains} />
        <StatCard label="Messages observed (30d)" value={formatInteger(overview.messageVolume)} />
        <StatCard
          label="Aligned pass rate (30d)"
          value={
            overview.alignedPassRate === null
              ? "Unavailable"
              : `${formatPercent(overview.alignedPassRate)}%`
          }
        />
        <StatCard label="Sending sources (30d)" value={formatInteger(overview.sendingSources)} />
      </section>

      <InclusionOriginPanel origins={overview.authenticityOrigins} />

      <section
        aria-label="Overview activity"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
          gap: "1.5rem",
          marginBottom: "1.75rem",
          alignItems: "start",
        }}
      >
        <AttentionPanel items={overview.attention} />
        <ActivityPanel items={overview.recentActivity} />
      </section>

      <AlignmentTrendPanel alignedPassRate={overview.alignedPassRate} />
    </>
  );
}

function InclusionOriginPanel({ origins }) {
  const resolvedOrigins = origins ?? emptyAuthenticityOrigins();
  return (
    <section aria-label="Report inclusion origin" className="overview-statistics-grid">
      <PopulationCard
        title="Authentically included"
        population={resolvedOrigins.authenticallyIncluded}
      />
      <PopulationCard title="Operator included" population={resolvedOrigins.operatorIncluded} />
      <PopulationCard title="Unassessed" population={resolvedOrigins.unassessed} />
    </section>
  );
}

function emptyAuthenticityOrigins() {
  const empty = { messageVolume: 0, alignedPassRate: null, sendingSources: 0 };
  return {
    authenticallyIncluded: empty,
    operatorIncluded: empty,
    unassessed: empty,
  };
}

function PopulationCard({ title, population }) {
  return (
    <Panel>
      <h2>{title}</h2>
      <dl className="panel-stack">
        <div>
          <dt>Messages observed (30d)</dt>
          <dd>{formatInteger(population.messageVolume)}</dd>
        </div>
        <div>
          <dt>Aligned pass rate</dt>
          <dd>
            {population.alignedPassRate === null
              ? "Unavailable"
              : `${formatPercent(population.alignedPassRate)}%`}
          </dd>
        </div>
        <div>
          <dt>Sending sources</dt>
          <dd>{formatInteger(population.sendingSources)}</dd>
        </div>
      </dl>
    </Panel>
  );
}

export function FirstRunOverview() {
  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">First run</p>
        <h1>Start by adding a monitored domain</h1>
        <p>
          Publishing the required DNS records is the point at which reporting can begin. Until then,
          an empty dashboard is expected.
        </p>
      </div>

      <div style={{ maxWidth: "40rem", marginBottom: "1.75rem" }}>
        <Stepper steps={onboardingSteps} />
      </div>

      <Panel style={{ maxWidth: "40rem", padding: "1.75rem" }}>
        <h2 style={{ margin: "0 0 1rem" }}>Set up reporting</h2>
        <ol style={onboardingListStyle}>
          <li>
            <strong>Add a monitored domain.</strong> Choose the domain and the ingest mode that fits
            its routing.
          </li>
          <li>
            <strong>Publish the generated DNS records.</strong> Verification checks the exact
            records, rather than asking for confirmation.
          </li>
          <li>
            <strong>Wait for reports.</strong> Receiver schedules vary, so first data may take
            several days after verification succeeds.
          </li>
        </ol>
        <div style={{ marginTop: "1.5rem" }}>
          <Button as="a" href="/domains/new">
            Add a monitored domain
          </Button>
        </div>
      </Panel>

      <Panel style={{ marginTop: "1.75rem" }}>
        <EmptyState title="No reports yet">
          There are no monitored domains yet. Once a domain is verified, this view will clearly
          distinguish waiting for reports from a missing DNS record that prevents delivery.
        </EmptyState>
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
          Every current stored snapshot is verified. This does not claim that an unchecked or stale
          result is healthy.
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
  const presentation = attentionPresentation[item.state] ?? unknownAttentionPresentation;
  const Icon = presentation.Icon;
  return (
    <li style={rowStyle}>
      <span style={iconTileStyle} aria-hidden="true">
        <Icon size={16} />
      </span>
      <a href={item.href} style={{ minWidth: 0, flex: 1, color: "inherit" }}>
        <strong style={{ display: "block" }}>{item.policyDomain}</strong>
        <span style={{ display: "block", color: "var(--color-ink-faint)" }}>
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
            const Icon = item.kind === "assessment" ? ShieldCheck : Activity;
            return (
              <li style={rowStyle} key={item.id}>
                <span style={iconTileStyle} aria-hidden="true">
                  <Icon size={16} />
                </span>
                <a href={item.href} style={{ minWidth: 0, flex: 1, color: "inherit" }}>
                  <strong style={{ display: "block" }}>{item.title}</strong>
                  <span
                    style={{
                      display: "block",
                      color: "var(--color-ink-faint)",
                    }}
                  >
                    {item.detail}
                  </span>
                </a>
                <Timestamp value={item.occurredAt} />
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function AlignmentTrendPanel({ alignedPassRate }) {
  const rate = alignedPassRate === null ? null : formatPercent(alignedPassRate);
  const position = alignedPassRate === null ? null : clampPercent(alignedPassRate);

  return (
    <Panel
      className="overview-trend-panel"
      aria-labelledby="overview-trend-heading"
      style={{ padding: "1.5rem" }}
    >
      <div style={trendHeaderStyle}>
        <div>
          <h2 id="overview-trend-heading" style={{ margin: 0 }}>
            Aligned pass rate, all domains
          </h2>
          <p style={trendCaptionStyle}>Last 30 days · count-weighted</p>
        </div>
        <span style={trendValueStyle}>{rate === null ? "Unavailable" : `${rate}%`}</span>
      </div>

      {rate === null ? (
        <div style={trendUnavailableStyle} role="note">
          No evaluated messages were available for the current 30-day window, so an aligned pass
          rate cannot be calculated.
        </div>
      ) : (
        <div
          role="img"
          aria-label={`Current aligned pass rate: ${rate}%. Historical daily series is unavailable.`}
          style={{ marginTop: "1.25rem" }}
        >
          <div style={trendTrackStyle}>
            <span style={{ ...trendFillStyle, width: `${position}%` }} />
            <span aria-hidden="true" style={{ ...trendMarkerStyle, left: `${position}%` }} />
          </div>
          <div style={trendScaleStyle} aria-hidden="true">
            <span>0%</span>
            <span>{rate}% current aggregate</span>
            <span>100%</span>
          </div>
          <p style={trendNoteStyle}>
            Historical daily points are not included in the overview response; this is a current
            30-day aggregate preview.
          </p>
        </div>
      )}

      <div style={trendFooterStyle}>
        <span style={trendLegendStyle}>
          <span aria-hidden="true" style={trendLegendDotStyle} />
          <span>Aligned pass rate</span>
        </span>
        <span>{rate === null ? "Unavailable" : `${rate}% current 30-day aggregate`}</span>
      </div>
    </Panel>
  );
}

function attentionDetail(item) {
  if (item.state === "unchecked") return "No stored DNS snapshot yet.";
  const counts = [];
  if (item.actionNeededCount > 0) {
    counts.push(
      `${item.actionNeededCount} record${item.actionNeededCount === 1 ? "" : "s"} need action`,
    );
  }
  if (item.uncheckedCount > 0) {
    counts.push(
      `${item.uncheckedCount} record${item.uncheckedCount === 1 ? "" : "s"} could not be checked`,
    );
  }
  if (item.stale) {
    counts.push(
      `Last checked ${item.observedAt === null ? "Unavailable" : formatOperatorTimestamp(item.observedAt)}`,
    );
  }
  return counts.length === 0 ? "Stored status needs review." : counts.join(" · ");
}

function formatInteger(value) {
  return Number(value).toLocaleString("en-GB");
}

function formatPercent(value) {
  return Number(value).toLocaleString("en-GB", { maximumFractionDigits: 1 });
}

function clampPercent(value) {
  return Math.min(100, Math.max(0, Number(value)));
}

const panelHeadingStyle = {
  padding: "1.1rem 1.25rem .75rem",
  margin: 0,
  fontSize: "1rem",
};

const onboardingSteps = [
  {
    title: "Add domain",
    description: "Choose a monitored domain and its ingest mode.",
  },
  {
    title: "Publish records",
    description: "Publish the exact DNS records generated for reporting.",
  },
  {
    title: "Wait for reports",
    description: "Receiver schedules vary, so first data may take several days.",
  },
];

const onboardingListStyle = {
  display: "grid",
  gap: ".875rem",
  paddingLeft: "1.25rem",
  margin: 0,
  color: "var(--color-ink-light)",
  fontSize: ".875rem",
  lineHeight: 1.6,
};

const listStyle = { listStyle: "none", margin: 0, padding: 0 };
const rowStyle = {
  display: "flex",
  alignItems: "center",
  gap: ".875rem",
  padding: ".875rem 1.25rem",
  borderTop: "1px solid var(--color-border)",
  fontSize: ".8125rem",
};
const iconTileStyle = {
  display: "grid",
  width: "2.25rem",
  height: "2.25rem",
  flexShrink: 0,
  placeItems: "center",
  borderRadius: "var(--radius-lg)",
  color: "var(--color-accent)",
  background: "var(--color-accent-light)",
};

const trendHeaderStyle = {
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "1rem",
  flexWrap: "wrap",
};
const trendCaptionStyle = {
  margin: ".25rem 0 0",
  color: "var(--color-ink-faint)",
  fontSize: ".75rem",
};
const trendValueStyle = {
  color: "var(--color-ink)",
  fontFamily: "var(--font-mono)",
  fontSize: "1.125rem",
  fontWeight: 600,
  fontVariantNumeric: "tabular-nums",
};
const trendTrackStyle = {
  position: "relative",
  height: ".5rem",
  overflow: "visible",
  borderRadius: "var(--radius-full)",
  background: "var(--color-canvas-deep)",
};
const trendFillStyle = {
  display: "block",
  height: "100%",
  borderRadius: "var(--radius-full)",
  background: "var(--color-accent)",
};
const trendMarkerStyle = {
  position: "absolute",
  top: "50%",
  width: ".875rem",
  height: ".875rem",
  border: "2px solid var(--color-surface)",
  borderRadius: "var(--radius-full)",
  background: "var(--color-accent)",
  boxShadow: "0 0 0 1px var(--color-accent)",
  transform: "translate(-50%, -50%)",
};
const trendScaleStyle = {
  display: "flex",
  justifyContent: "space-between",
  gap: ".75rem",
  marginTop: ".5rem",
  color: "var(--color-muted)",
  fontSize: ".6875rem",
};
const trendNoteStyle = {
  margin: ".75rem 0 0",
  color: "var(--color-muted)",
  fontSize: ".75rem",
};
const trendUnavailableStyle = {
  marginTop: "1.25rem",
  padding: "1rem",
  border: "1px dashed var(--color-border)",
  borderRadius: "var(--radius-lg)",
  color: "var(--color-muted)",
  background: "var(--color-canvas-deep)",
  fontSize: ".8125rem",
};
const trendFooterStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: ".75rem",
  flexWrap: "wrap",
  marginTop: ".75rem",
  paddingTop: ".75rem",
  borderTop: "1px solid var(--color-border)",
  color: "var(--color-ink-faint)",
  fontSize: ".75rem",
};
const trendLegendStyle = {
  display: "inline-flex",
  alignItems: "center",
  gap: ".5rem",
  color: "var(--color-ink-light)",
};
const trendLegendDotStyle = {
  width: ".5rem",
  height: ".5rem",
  flexShrink: 0,
  borderRadius: "var(--radius-full)",
  background: "var(--color-accent)",
};
