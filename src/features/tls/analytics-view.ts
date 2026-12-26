import { StatusWord, type StatusWordStatus } from "@m7kni/ui";
import { createElement as h, type ReactElement, type ReactNode } from "react";
import { formatPeriod } from "../../client/utc-date";
import type {
  TlsReportingRecordStatus,
  TlsReportingVerification,
} from "../../domains/tls-reporting-types";

import type { TlsRptAnalytics, TlsRptTimePoint } from "./analytics-model";

export interface TlsRptAnalyticsViewProps {
  readonly analytics: TlsRptAnalytics;
  readonly tlsReporting?: TlsReportingVerification | undefined;
}

const TLS_STATUS_BADGE: Record<
  TlsReportingRecordStatus,
  { readonly status: StatusWordStatus; readonly label: string }
> = {
  published: { status: "ok", label: "Published" },
  missing: { status: "info", label: "Not published" },
  mismatch: { status: "warn", label: "Different destination" },
  malformed: { status: "warn", label: "Malformed record" },
  unverifiable: { status: "info", label: "Could not be checked" },
  unchecked: { status: "info", label: "Not yet checked" },
};

function renderEmptyState(
  analytics: TlsRptAnalytics,
  tlsReporting?: TlsReportingVerification,
): ReactElement {
  const domain = analytics.policyDomain;
  const recordName = tlsReporting?.name ?? `_smtp._tls.${domain}`;
  const expectedRecord = tlsReporting?.expected ?? "v=TLSRPTv1; rua=mailto:<report-address>";
  const destinations = tlsReporting?.expectedDestinations ?? [];
  const badge = tlsReporting === undefined ? null : TLS_STATUS_BADGE[tlsReporting.status];

  return h(
    "section",
    { className: "grid gap-4 border-l-2 border-strong bg-surface px-6 py-4", role: "status" },
    h(
      "div",
      { className: "grid gap-1" },
      h(
        "h1",
        { className: "text-lg font-semibold text-ink" },
        "No TLS delivery reports were received in this range",
      ),
      h(
        "p",
        { className: "text-sm text-ink-soft" },
        "Coverage is voluntary. Missing coverage is not evidence that delivery succeeded.",
      ),
      h(
        "p",
        { className: "text-sm text-ink-soft" },
        "Public TLS-RPT submissions are not sender-verified and may be forged.",
      ),
    ),
    h(
      "div",
      { className: "grid gap-3 border-t border-border pt-4" },
      h(
        "div",
        { className: "flex flex-wrap items-center gap-2" },
        h(
          "h2",
          { className: "text-sm font-semibold text-ink" },
          "Optional TLS reporting DNS setup",
        ),
        h("span", { className: "text-xs text-ink-muted" }, "Optional"),
      ),
      badge === null
        ? null
        : h(
            "div",
            { className: "flex flex-wrap items-center gap-2 text-sm" },
            h("span", { className: "font-medium text-ink" }, "DNS status:"),
            h(StatusWord, { status: badge.status, label: badge.label }),
            tlsReporting?.checkedAt == null
              ? null
              : h(
                  "span",
                  { className: "text-xs text-ink-muted" },
                  `Last checked ${tlsReporting.checkedAt}`,
                ),
          ),
      h(
        "p",
        { className: "text-sm text-ink-soft" },
        tlsReporting?.detail ??
          `TLS reporting is optional and never marks DMARC-only domains incomplete. Publish a TXT record at ${recordName} to ask sending mail servers for TLS delivery reports.`,
      ),
      h(
        "dl",
        { className: "grid gap-2 text-sm" },
        h(
          "div",
          { className: "grid gap-0.5" },
          h("dt", { className: "text-xs font-medium text-ink-muted" }, "TXT record name"),
          h(
            "dd",
            null,
            h("code", { className: "break-all font-mono text-xs text-ink" }, recordName),
          ),
        ),
        h(
          "div",
          { className: "grid gap-0.5" },
          h("dt", { className: "text-xs font-medium text-ink-muted" }, "Expected TXT value"),
          h(
            "dd",
            null,
            h("code", { className: "break-all font-mono text-xs text-ink" }, expectedRecord),
          ),
        ),
        destinations.length === 0
          ? null
          : h(
              "div",
              { className: "grid gap-1" },
              h(
                "dt",
                { className: "text-xs font-medium text-ink-muted" },
                "Accepted reporting destinations",
              ),
              h(
                "dd",
                null,
                h(
                  "ul",
                  { className: "grid gap-1 list-none p-0" },
                  destinations.map((destination) =>
                    h(
                      "li",
                      { key: destination },
                      h("code", { className: "break-all font-mono text-xs text-ink" }, destination),
                    ),
                  ),
                ),
              ),
            ),
        tlsReporting === undefined || tlsReporting.observed.length === 0
          ? null
          : h(
              "div",
              { className: "grid gap-1" },
              h("dt", { className: "text-xs font-medium text-ink-muted" }, "Observed TXT values"),
              h(
                "dd",
                null,
                h(
                  "ul",
                  { className: "grid gap-1 list-none p-0" },
                  tlsReporting.observed.map((value) =>
                    h(
                      "li",
                      { key: value },
                      h("code", { className: "break-all font-mono text-xs text-ink" }, value),
                    ),
                  ),
                ),
              ),
            ),
      ),
      h(
        "a",
        {
          className: "inline-link w-fit text-sm font-medium",
          href: `/domains/${encodeURIComponent(domain)}`,
        },
        "Review DNS records and verify",
      ),
    ),
  );
}

export function TlsRptAnalyticsView({
  analytics,
  tlsReporting,
}: TlsRptAnalyticsViewProps): ReactElement {
  if (analytics.timeSeries.length === 0) {
    return renderEmptyState(analytics, tlsReporting);
  }

  return h(
    "article",
    {
      "aria-labelledby": "tls-rpt-heading",
      className: "grid min-w-0 gap-6",
      "data-v2-list": "tls",
    },
    h(
      "header",
      { className: "grid gap-1" },
      h(
        "p",
        { className: "font-mono text-2xs font-medium tracking-label text-ink-muted uppercase" },
        "TLS reporting",
      ),
      h(
        "h1",
        { className: "text-lg font-semibold text-ink", id: "tls-rpt-heading" },
        "Reported TLS delivery",
      ),
      h(
        "p",
        { className: "mt-1 text-sm text-ink-soft" },
        `For ${analytics.policyDomain}, this summarizes what public TLS-RPT submissions claim about delivery; it is not a synthetic probe. Public TLS-RPT submissions are not sender-verified and may be forged.`,
      ),
    ),
    analytics.truncated === true
      ? h(
          "p",
          {
            className: "border-l-2 border-warn bg-surface px-6 py-4 text-sm text-ink-soft",
            role: "note",
          },
          "Some sections in this range exceeded the 5,000-row display limit; only the top groups are shown.",
        )
      : null,
    analytics.saturated === true
      ? h(
          "p",
          {
            className: "border-l-2 border-warn bg-surface px-6 py-4 text-sm text-ink-soft",
            role: "note",
          },
          "One or more session counts exceeded the safe integer limit and were capped at 9,007,199,254,740,991.",
        )
      : null,
    h(
      "section",
      {
        "aria-label": "TLS delivery totals",
        className:
          "grid divide-y divide-border border-y border-border bg-surface sm:grid-cols-3 sm:divide-x sm:divide-y-0",
      },
      h(Stat, {
        label: "Successful sessions",
        value: formatCount(analytics.totals.successfulSessions),
      }),
      h(Stat, { label: "Failed sessions", value: formatCount(analytics.totals.failedSessions) }),
      h(Stat, { label: "Reporting senders", value: formatCount(analytics.reporters.length) }),
    ),
    h(
      SurfacePanel,
      {
        id: "tls-over-time-heading",
        title: "Policy-wide submitted sessions over time",
        note: "Successful and failed session totals are reported for the policy as a whole and cannot be attributed to an individual MX host. Policy MX targets describe the policy that was evaluated, not where a session landed.",
      },
      h(
        TableRegion,
        {
          caption: "Policy-wide submitted totals by reporting period and policy MX target set",
          label: "Scrollable TLS delivery results",
          labels: [
            "Reporting period",
            "Policy MX target set",
            "Successful",
            "Failed",
            "Success rate",
          ],
        },
        analytics.timeSeries.map((point) =>
          h(
            "tr",
            {
              className: tableRowClass,
              key: `${String(point.periodStart)}:${String(point.periodEnd)}:${point.policyMxTargets.join(",")}`,
            },
            h(
              "th",
              { className: tableCellClass, scope: "row" },
              formatPeriod(point.periodStart, point.periodEnd),
            ),
            h(
              "td",
              { className: tableCellClass },
              point.policyMxTargets.length === 0
                ? "Not reported"
                : point.policyMxTargets.join(", "),
            ),
            h(
              "td",
              { className: `${tableCellClass} text-right font-mono tabular-nums` },
              formatCount(point.successfulSessions),
            ),
            h(
              "td",
              { className: `${tableCellClass} text-right font-mono tabular-nums` },
              formatCount(point.failedSessions),
            ),
            h(
              "td",
              { className: `${tableCellClass} text-right font-mono tabular-nums` },
              formatTimePointRate(point),
            ),
          ),
        ),
      ),
    ),
    h(
      SurfacePanel,
      { id: "tls-failures-heading", title: "Failure explanations" },
      analytics.failureTypes.length === 0
        ? h(
            "p",
            { className: "text-sm text-ink-soft" },
            "No failed sessions were described by reporting senders in this range.",
          )
        : h(
            TableRegion,
            {
              caption: "Failed sessions by reported result type",
              label: "Scrollable TLS failure explanations",
              labels: ["Result type", "Failed sessions", "What it means"],
            },
            analytics.failureTypes.map((failure) =>
              h(
                "tr",
                { className: tableRowClass, key: failure.resultType },
                h("th", { className: tableCellClass, scope: "row" }, failure.resultType),
                h(
                  "td",
                  { className: `${tableCellClass} text-right font-mono tabular-nums` },
                  formatCount(failure.failedSessions),
                ),
                h("td", { className: tableCellClass }, failure.explanation),
              ),
            ),
          ),
    ),
    h(
      SurfacePanel,
      {
        id: "tls-failing-mx-heading",
        title: "Failing MX hosts",
        note: "MX host rankings use failure details only. Successful sessions are never allocated to these hosts.",
      },
      analytics.failingMxHosts.length === 0
        ? h(
            "p",
            { className: "text-sm text-ink-soft" },
            "No reporting sender identified a failing MX host in this range.",
          )
        : h(
            "ol",
            { className: "mt-3 grid gap-2 pl-5 text-sm text-ink-soft" },
            analytics.failingMxHosts.map((host) =>
              h(
                "li",
                { key: host.mxHost },
                h(
                  "strong",
                  { className: "font-mono font-medium text-ink" },
                  `${String(host.rank)}. ${host.mxHost}`,
                ),
                ` - ${formatCount(host.failedSessions)} failed sessions`,
              ),
            ),
          ),
    ),
    h(
      SurfacePanel,
      { id: "tls-certificate-health-heading", title: "Certificate health by MX host" },
      analytics.failingMxHosts.length === 0
        ? h(
            "p",
            { className: "text-sm text-ink-soft" },
            "No MX-host certificate evidence is available in this reporting range.",
          )
        : h(
            "ul",
            { className: "mt-3 grid gap-3 p-0 list-none" },
            analytics.failingMxHosts.map((host) =>
              h(
                "li",
                {
                  className:
                    "flex flex-wrap items-center gap-2 rounded-lg border border-border p-3",
                  key: host.mxHost,
                },
                h("code", { className: "font-mono text-xs text-ink" }, host.mxHost),
                h(StatusWord, { status: "info", label: "Inconclusive" }),
                h(
                  "span",
                  { className: "basis-full text-xs text-ink-muted" },
                  "Observed TLS-RPT failure detail identifies this MX host, but the available aggregate does not safely join a certificate result type to it.",
                ),
              ),
            ),
          ),
    ),
    h(
      SurfacePanel,
      {
        id: "tls-reporters-heading",
        title: "Reporting-sender coverage",
        note: "A name appearing here means a submission claimed that reporting sender; it does not verify sender identity. Absence means coverage is unknown, not that no delivery occurred.",
      },
      h(
        TableRegion,
        {
          caption: "Senders contributing TLS delivery reports",
          label: "Scrollable TLS reporting-sender coverage",
          labels: ["Reporting sender", "Reports", "Observed period", "Successful", "Failed"],
        },
        analytics.reporters.map((reporter) =>
          h(
            "tr",
            { className: tableRowClass, key: reporter.reporter },
            h("th", { className: tableCellClass, scope: "row" }, reporter.reporter),
            h(
              "td",
              { className: `${tableCellClass} text-right font-mono tabular-nums` },
              formatCount(reporter.reportCount),
            ),
            h(
              "td",
              { className: tableCellClass },
              formatPeriod(reporter.firstPeriodStart, reporter.lastPeriodEnd),
            ),
            h(
              "td",
              { className: `${tableCellClass} text-right font-mono tabular-nums` },
              formatCount(reporter.successfulSessions),
            ),
            h(
              "td",
              { className: `${tableCellClass} text-right font-mono tabular-nums` },
              formatCount(reporter.failedSessions),
            ),
          ),
        ),
      ),
    ),
    h(
      SurfacePanel,
      { id: "tls-certificate-limits-heading", title: "Certificate health limitations" },
      h(
        "ul",
        { className: "mt-3 grid gap-2 pl-5 text-sm text-ink-soft" },
        h(
          "li",
          null,
          "Certificate health is based on passive TLS-RPT observations unless an external SMTP probe is configured.",
        ),
        h(
          "li",
          null,
          "TLS-RPT reporting is best-effort, so silence is not evidence of healthy delivery.",
        ),
        h(
          "li",
          null,
          "A probe is point-in-time evidence and cannot prove trust across every sender’s trust store.",
        ),
        h(
          "li",
          null,
          "Some TLS reports omit the MX hostname, so those observations cannot be assigned to per-host history.",
        ),
      ),
    ),
  );
}

interface StatProps {
  readonly label: string;
  readonly value: string;
}

function Stat({ label, value }: StatProps): ReactElement {
  return h(
    "dl",
    { className: "grid gap-1 px-6 py-4" },
    h(
      "dt",
      { className: "font-mono text-2xs font-medium tracking-label text-ink-muted uppercase" },
      label,
    ),
    h("dd", { className: "font-mono text-xl font-semibold tabular-nums text-ink" }, value),
  );
}

interface SurfacePanelProps {
  readonly children?: ReactNode;
  readonly id: string;
  readonly note?: string;
  readonly title: string;
}

function SurfacePanel({
  children = null,
  id,
  note = undefined,
  title,
}: SurfacePanelProps): ReactElement {
  return h(
    "section",
    { "aria-labelledby": id, className: "min-w-0 border-y border-border bg-surface" },
    h(
      "div",
      { className: "px-6 py-4" },
      h("h2", { className: "text-base font-semibold text-ink", id }, title),
      note === undefined
        ? null
        : h("p", { className: "mt-1 text-sm text-ink-soft", role: "note" }, note),
      children,
    ),
  );
}

interface TableRegionProps {
  readonly caption: string;
  readonly children?: ReactNode;
  readonly label: string;
  readonly labels: readonly string[];
}

function TableRegion({ caption, children = null, label, labels }: TableRegionProps): ReactElement {
  return h(
    "div",
    {
      "aria-label": label,
      className: "mt-4 w-full max-w-full overflow-x-auto",
      role: "region",
      tabIndex: 0,
    },
    h(
      "table",
      { className: "w-full min-w-[42rem] border-collapse text-sm text-ink-soft" },
      h("caption", { className: "sr-only" }, caption),
      tableHead(labels),
      h("tbody", null, children),
    ),
  );
}

const tableRowClass = "border-b border-border last:border-0 hover:bg-hover";
const tableCellClass = "h-9 px-2 text-sm text-ink";

function tableHead(labels: readonly string[]): ReactElement {
  return h(
    "thead",
    { className: "text-left text-xs text-ink-muted" },
    h(
      "tr",
      { className: "border-b border-border" },
      labels.map((label) =>
        h(
          "th",
          {
            className: "h-8 px-2 text-left text-xs font-medium text-ink-muted",
            key: label,
            scope: "col",
          },
          label,
        ),
      ),
    ),
  );
}

function formatCount(value: number): string {
  return new Intl.NumberFormat("en").format(value);
}

function formatTimePointRate(point: TlsRptTimePoint): string {
  if (point.successRate !== undefined) {
    return point.successRate === null ? "Not available" : `${point.successRate.toFixed(1)}%`;
  }
  if (point.saturated === true) {
    return "Not available";
  }
  return formatRate(point.successfulSessions, point.failedSessions);
}

function formatRate(successful: number, failed: number): string {
  const total = successful + failed;
  return total === 0 ? "Not available" : `${((successful / total) * 100).toFixed(1)}%`;
}
