import { utcDate } from "../../client/utc-date.ts";
import { Button, StatStrip, StatusWord } from "@m7kni/ui";
import {
  ActivityIcon,
  ClockIcon,
  FileTextIcon,
  ShieldWarningIcon,
  WarningIcon,
} from "@phosphor-icons/react";

import { formatOperatorTimestamp, Timestamp } from "../../client/presentation.jsx";
import AlignmentTrendPanel from "./alignment-trend.jsx";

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
        className="phone-stat-strip overview-statistics-grid grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"
        data-v2-stat-strip="overview-primary"
        stats={primaryStats(overview)}
      />

      <section aria-label="Overview activity" className="grid items-start gap-6 lg:grid-cols-2">
        <AttentionPanel items={overview.attention} />
        <ActivityPanel
          items={overview.activityFeed ?? overview.recentActivity}
          daily={overview.activityFeed !== undefined}
        />
      </section>

      <AlignmentTrendPanel
        days={overview.alignmentTrend}
        alignedPassRate={overview.alignedPassRate}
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
          className="phone-stat-strip"
          data-v2-stat-strip="overview-inclusion"
          stats={inclusionStats(overview.authenticityOrigins)}
        />
      </section>
    </div>
  );
}

function AlertDeliveryWarning({ count = 0 }) {
  if (count === 0) return null;
  return (
    <section className="border-l-2 border-warn bg-surface px-6 py-4" role="alert">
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
          <Button nativeButton={false} render={<a href="/domains/new" />} size="sm">
            Add a monitored domain
          </Button>
        </div>
      </section>

      <section
        className="border-l-2 border-strong bg-surface px-6 py-4"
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
    <section
      className="min-w-0 border-y border-border bg-surface"
      aria-labelledby="attention-heading"
    >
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
    <li className="grid gap-2 px-6 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Icon aria-hidden="true" className="size-4 text-ink-muted" />
        <a
          className="min-w-0 font-mono text-sm font-medium break-all text-ink underline"
          href={item.href}
        >
          {item.policyDomain}
        </a>
        <AttentionStatus presentation={presentation} state={item.state} />
      </div>
      {item.recordsToReview?.length > 0 ? (
        <ul className="grid gap-2 text-xs text-ink-soft" aria-label="DNS records to review">
          {item.recordsToReview.map((record) => (
            <li key={record.name}>
              <code className="break-all text-ink">{record.name}</code> TXT
              <span className="block">{recordNextStep(record, item.stale)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-ink-muted">{attentionDetail(item)}</p>
      )}
      {item.stale && item.observedAt !== null && item.recordsToReview?.length > 0 ? (
        <p className="text-xs text-ink-muted">
          Last checked <Timestamp value={item.observedAt} />
        </p>
      ) : null}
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

function recordNextStep(record, stale) {
  if (stale) return "Verify DNS again before making changes; this result is out of date.";
  if (record.status === "not-checked") return "Open the domain and verify this record.";
  if (record.status === "unverifiable") return "Retry the DNS check before changing this record.";
  if (record.kind === "external-authorization") {
    return record.status === "missing"
      ? "Publish the required authorisation TXT in the reporting zone."
      : "Correct the authorisation TXT in the reporting zone to match the domain setup.";
  }
  if (record.status === "missing")
    return "Review the required DMARC TXT record and publish it in your DNS.";
  return "Review the required reporting address and correct the existing DMARC record without weakening its policy.";
}

function ActivityPanel({ items, daily }) {
  return (
    <section
      className="min-w-0 border-y border-border bg-surface"
      aria-labelledby="activity-heading"
    >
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
          Reports, alerts and daily assessment summaries appear after they are stored.
        </EmptyRegion>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((item) => {
            const Icon =
              item.kind === "assessment"
                ? ShieldWarningIcon
                : item.kind === "report"
                  ? FileTextIcon
                  : ActivityIcon;
            const isDailySummary = daily && item.kind === "assessment";
            const day = item.occurredAt.slice(0, 10);
            return (
              <li
                className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 px-6 py-3 xl:grid-cols-[auto_minmax(0,1fr)_auto]"
                key={item.id}
                data-overview-activity-kind={item.kind}
              >
                <Icon aria-hidden="true" className="size-4 text-ink-muted" />
                <a className="min-w-0" href={item.href}>
                  <strong className="block text-sm font-medium text-ink">{item.title}</strong>
                  <span className="block wrap-anywhere text-xs text-ink-muted">{item.detail}</span>
                </a>
                <div className="col-start-2 text-xs xl:col-start-3">
                  {isDailySummary ? (
                    <time dateTime={day} className="font-mono text-ink-muted">
                      {utcDate(day)} UTC
                    </time>
                  ) : (
                    <Timestamp value={item.occurredAt} />
                  )}
                </div>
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
