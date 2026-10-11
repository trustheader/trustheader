import { Button, StatStrip, StatusWord } from "@m7kni/ui";
import { ActivityIcon, ClockIcon, ShieldWarningIcon, WarningIcon } from "@phosphor-icons/react";

import { formatOperatorTimestamp, Timestamp } from "../../client/presentation.jsx";

const attentionPresentation = {
  "action-needed": {
    label: "Action needed",
    status: "fail",
    Icon: ShieldWarningIcon,
  },
  "could-not-check": {
    label: "Could not check",
    status: "warn",
    Icon: WarningIcon,
  },
  stale: { label: "Stale", status: "warn", Icon: ClockIcon },
  unchecked: {
    label: "Not checked",
    neutralWord: "NOT CHECKED",
    status: null,
    Icon: ClockIcon,
  },
};

const unknownAttentionPresentation = {
  label: "Unknown state",
  neutralWord: "UNKNOWN",
  status: null,
  Icon: ClockIcon,
};

export default function Overview({ overview }) {
  if (overview.monitoredDomains === 0)
    return (
      <>
        <AlertDeliveryWarning count={overview.undeliverableAlertRules} />
        <FirstRunOverview />
      </>
    );

  return (
    <div className="grid gap-6" data-v2-dashboard="overview">
      <header className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Monitoring
        </p>
        <h1 className="text-lg font-semibold text-ink">Overview</h1>
        <p className="text-sm text-ink-soft">
          Current stored posture and observed mail activity across {overview.monitoredDomains}{" "}
          monitored {overview.monitoredDomains === 1 ? "domain" : "domains"}.
        </p>
      </header>

      <AlertDeliveryWarning count={overview.undeliverableAlertRules} />

      <StatStrip
        aria-label="Overview statistics"
        className="overview-statistics-grid grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"
        data-v2-stat-strip="overview-primary"
        stats={primaryStats(overview)}
      />

      <section aria-label="Report inclusion origin" className="grid gap-3">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Report inclusion origin
          </p>
          <p className="text-xs text-ink-muted">
            These populations stay separate so operator-included and unassessed traffic cannot be
            mistaken for authentic evidence.
          </p>
        </div>
        <StatStrip
          data-v2-stat-strip="overview-inclusion"
          stats={inclusionStats(overview.authenticityOrigins)}
        />
      </section>

      <section aria-label="Overview activity" className="grid items-start gap-6 lg:grid-cols-2">
        <AttentionPanel items={overview.attention} />
        <ActivityPanel items={overview.recentActivity} />
      </section>

      <AlignmentTrendPanel alignedPassRate={overview.alignedPassRate} />
    </div>
  );
}

function AlertDeliveryWarning({ count = 0 }) {
  if (count === 0) return null;
  return (
    <section className="border-l-2 border-warning bg-surface px-6 py-4" role="alert">
      <h2 className="text-sm font-semibold text-ink">
        {count} enabled alert {count === 1 ? "rule has" : "rules have"} no delivery channel
      </h2>
      <p className="mt-1 text-sm text-ink-soft">
        Alerts are recorded but will not be delivered.{" "}
        <a className="text-primary underline" href="/alerts">
          Configure alert delivery
        </a>
        .
      </p>
    </section>
  );
}

function primaryStats(overview) {
  return [
    {
      label: "Domains monitored",
      value: formatInteger(overview.monitoredDomains),
    },
    {
      label: "Messages observed (30d)",
      value: formatInteger(overview.messageVolume),
    },
    {
      label: "Aligned pass rate (30d)",
      value:
        overview.alignedPassRate === null
          ? "Unavailable"
          : `${formatPercent(overview.alignedPassRate)}%`,
    },
    {
      label: "Sending sources (30d)",
      value: formatInteger(overview.sendingSources),
    },
  ];
}

function inclusionStats(origins) {
  const resolvedOrigins = origins ?? emptyAuthenticityOrigins();
  return [
    populationStat("Authentically included", resolvedOrigins.authenticallyIncluded),
    populationStat("Operator included", resolvedOrigins.operatorIncluded),
    populationStat("Unassessed", resolvedOrigins.unassessed),
  ];
}

function populationStat(label, population) {
  const passRate =
    population.alignedPassRate === null
      ? "Aligned pass rate unavailable"
      : `${formatPercent(population.alignedPassRate)}% aligned pass rate`;
  return {
    label,
    value: formatInteger(population.messageVolume),
    note: `${passRate} · ${formatInteger(population.sendingSources)} sending sources`,
  };
}

function emptyAuthenticityOrigins() {
  const empty = { messageVolume: 0, alignedPassRate: null, sendingSources: 0 };
  return {
    authenticallyIncluded: empty,
    operatorIncluded: empty,
    unassessed: empty,
  };
}

export function FirstRunOverview() {
  return (
    <div className="grid max-w-3xl gap-6" data-v2-dashboard="overview">
      <header className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          First run
        </p>
        <h1 className="text-lg font-semibold text-ink">Start by adding a monitored domain</h1>
        <p className="text-sm text-ink-soft">
          Publishing the required DNS records is the point at which reporting can begin. Until then,
          an empty dashboard is expected.
        </p>
      </header>

      <ol
        className="grid divide-y divide-border border-y border-border"
        data-v2-journey-rail="first-run"
      >
        {onboardingSteps.map((step, index) => (
          <li className="grid grid-cols-[2rem_1fr] gap-3 px-5 py-4" key={step.title}>
            <span className="font-mono text-xs text-ink-muted" aria-hidden="true">
              {String(index + 1).padStart(2, "0")}
            </span>
            <div>
              <h2 className="text-sm font-semibold text-ink">{step.title}</h2>
              <p className="mt-1 text-sm text-ink-soft">{step.description}</p>
            </div>
          </li>
        ))}
      </ol>

      <section
        className="grid gap-4 border-y border-border bg-surface px-6 py-5"
        aria-labelledby="setup-heading"
      >
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Next action
          </p>
          <h2 id="setup-heading" className="text-md font-semibold text-ink">
            Set up reporting
          </h2>
        </div>
        <ol className="grid list-decimal gap-3 pl-5 text-sm text-ink-soft">
          <li>
            <strong className="font-medium text-ink">Add a monitored domain.</strong> Choose the
            domain and the ingest mode that fits its routing.
          </li>
          <li>
            <strong className="font-medium text-ink">Publish the generated DNS records.</strong>{" "}
            Verification checks the exact records, rather than asking for confirmation.
          </li>
          <li>
            <strong className="font-medium text-ink">Wait for reports.</strong> Receiver schedules
            vary, so first data may take several days after verification succeeds.
          </li>
        </ol>
        <div>
          <Button asChild size="sm">
            <a href="/domains/new">Add a monitored domain</a>
          </Button>
        </div>
      </section>

      <section
        className="border-l-2 border-border-strong bg-surface px-6 py-4"
        aria-labelledby="empty-overview-heading"
      >
        <h2 id="empty-overview-heading" className="text-sm font-semibold text-ink">
          No reports yet
        </h2>
        <p className="mt-1 text-sm text-ink-soft">
          There are no monitored domains yet. Once a domain is verified, this view will clearly
          distinguish waiting for reports from a missing DNS record that prevents delivery.
        </p>
      </section>
    </div>
  );
}

function AttentionPanel({ items }) {
  return (
    <section className="border-y border-border bg-surface" aria-labelledby="attention-heading">
      <div className="border-b border-border px-6 py-3">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Review queue
        </p>
        <h2 id="attention-heading" className="text-md font-semibold text-ink">
          Domains needing attention
        </h2>
      </div>
      {items.length === 0 ? (
        <EmptyRegion title="No stored domain-health findings">
          Every current stored snapshot is verified. This does not claim that an unchecked or stale
          result is healthy.
        </EmptyRegion>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((item) => (
            <AttentionRow item={item} key={item.policyDomain} />
          ))}
        </ul>
      )}
    </section>
  );
}

function AttentionRow({ item }) {
  const presentation = attentionPresentation[item.state] ?? unknownAttentionPresentation;
  const Icon = presentation.Icon;
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-6 py-3">
      <Icon aria-hidden="true" className="size-4 text-ink-muted" />
      <a className="min-w-0" href={item.href}>
        <strong className="block font-mono text-sm font-medium text-ink">
          {item.policyDomain}
        </strong>
        <span className="block text-xs text-ink-muted">{attentionDetail(item)}</span>
      </a>
      <AttentionStatus presentation={presentation} state={item.state} />
    </li>
  );
}

function AttentionStatus({ presentation, state }) {
  if (presentation.status !== null) {
    return (
      <StatusWord
        data-v2-status-word={state}
        note={presentation.label}
        status={presentation.status}
      />
    );
  }
  return (
    <span className="inline-flex items-baseline gap-2" data-v2-status-word={state}>
      <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em] text-ink-muted">
        ○ {presentation.neutralWord}
      </span>
      <span className="text-xs text-ink-muted">{presentation.label}</span>
    </span>
  );
}

function ActivityPanel({ items }) {
  return (
    <section className="border-y border-border bg-surface" aria-labelledby="activity-heading">
      <div className="border-b border-border px-6 py-3">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Stored events
        </p>
        <h2 id="activity-heading" className="text-md font-semibold text-ink">
          Recent activity
        </h2>
      </div>
      {items.length === 0 ? (
        <EmptyRegion title="No persisted activity yet">
          Assessments and alert events will appear here after they are stored.
        </EmptyRegion>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((item) => {
            const Icon = item.kind === "assessment" ? ShieldWarningIcon : ActivityIcon;
            return (
              <li
                className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-6 py-3"
                key={item.id}
              >
                <Icon aria-hidden="true" className="size-4 text-ink-muted" />
                <a className="min-w-0" href={item.href}>
                  <strong className="block text-sm font-medium text-ink">{item.title}</strong>
                  <span className="block truncate text-xs text-ink-muted">{item.detail}</span>
                </a>
                <Timestamp value={item.occurredAt} />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function EmptyRegion({ title, children }) {
  return (
    <div className="px-6 py-5">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <p className="mt-1 text-sm text-ink-soft">{children}</p>
    </div>
  );
}

function AlignmentTrendPanel({ alignedPassRate }) {
  const rate = alignedPassRate === null ? null : formatPercent(alignedPassRate);
  const position = alignedPassRate === null ? null : clampPercent(alignedPassRate);

  return (
    <section
      className="border-y border-border bg-surface px-6 py-5"
      aria-labelledby="overview-trend-heading"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Alignment trend
          </p>
          <h2 id="overview-trend-heading" className="text-md font-semibold text-ink">
            Aligned pass rate, all domains
          </h2>
          <p className="text-xs text-ink-muted">Last 30 days · count-weighted</p>
        </div>
        <span className="font-mono text-xl font-semibold tabular-nums text-ink">
          {rate === null ? "Unavailable" : `${rate}%`}
        </span>
      </div>

      {rate === null ? (
        <div
          className="mt-5 border border-dashed border-border px-4 py-3 text-sm text-ink-muted"
          role="note"
        >
          No evaluated messages were available for the current 30-day window, so an aligned pass
          rate cannot be calculated.
        </div>
      ) : (
        <div
          aria-label={`Current aligned pass rate: ${rate}%. Historical daily series is unavailable.`}
          className="mt-5"
          role="img"
        >
          <div className="relative h-2 bg-[color-mix(in_oklab,var(--color-fg-default)_14%,var(--color-bg-surface))]">
            <span className="block h-full bg-accent" style={{ width: `${position}%` }} />
            <span
              aria-hidden="true"
              className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 border-2 border-surface bg-accent"
              style={{ left: `${position}%` }}
            />
          </div>
          <div
            aria-hidden="true"
            className="mt-2 flex justify-between font-mono text-2xs text-ink-muted"
          >
            <span>0%</span>
            <span>{rate}% current aggregate</span>
            <span>100%</span>
          </div>
          <p className="mt-3 text-xs text-ink-muted">
            Historical daily points are not included in the overview response; this is a current
            30-day aggregate preview.
          </p>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3 text-xs text-ink-muted">
        <span className="inline-flex items-center gap-2">
          <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
          <span>Aligned pass rate</span>
        </span>
        <span>{rate === null ? "Unavailable" : `${rate}% current 30-day aggregate`}</span>
      </div>
    </section>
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
