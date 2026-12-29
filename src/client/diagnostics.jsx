import {
  StatStrip,
  StatusWord,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tabs as V2Tabs,
} from "@m7kni/ui";
import { useCallback, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { diagnosticsCopy } from "../shared/operator-copy.ts";
import { documentationLink } from "./documentation-link.js";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { requestData, useLoad } from "./surface-shared.jsx";

const alertSeverities = new Set(["warn", "critical", "info"]);
const deliveryStates = new Set(["pending", "delivered", "digested", "failed"]);
const throughputStates = new Set(["observed", "expected-empty", "unknown"]);

export async function loadDiagnostics(request = defaultFetch, signal = undefined) {
  const { diagnostics } = await requestData("/api/v1/diagnostics", {
    request,
    signal,
    validate: (data) => isDiagnostics(data?.diagnostics),
    invalidResponseError: "The diagnostics response was invalid.",
  });
  return diagnostics;
}

export default function DiagnosticsPage() {
  const state = useLoad(useCallback((signal) => loadDiagnostics(defaultFetch, signal), []));

  if (state.status === "loading") {
    return (
      <section
        className="grid min-w-0 gap-6 text-ink"
        data-screen="diagnostics"
        data-v2-list="diagnostics"
      >
        <RouteLoadingState label="Loading pipeline diagnostics" />
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section
        className="grid min-w-0 gap-6 text-ink"
        data-screen="diagnostics"
        data-v2-list="diagnostics"
      >
        <ErrorState
          title="Pipeline diagnostics could not load"
          action={<Button onClick={state.retry}>Try again</Button>}
        >
          {state.detail}
        </ErrorState>
      </section>
    );
  }
  return <DiagnosticsView diagnostics={state.data} />;
}

export function DiagnosticsView({ diagnostics }) {
  const [tab, setTab] = useState("reporter");
  const unresolvedTrend = unresolvedPayloadTrend(diagnostics);
  return (
    <section
      aria-labelledby="diagnostics-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="diagnostics"
      data-v2-list="diagnostics"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Operations
        </p>
        <h1 className="text-lg font-semibold text-ink" id="diagnostics-heading">
          Diagnostics
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          How reliably reports are arriving and being processed, across every monitored domain. This
          is pipeline health, not domain compliance. See Assessments for that.
        </p>
        <p className="mt-1 text-sm text-ink-soft">
          <a
            className="inline-link"
            {...documentationLink("runbooks/ingest-not-producing-reports/")}
          >
            Runbook: troubleshoot missing reports
          </a>
        </p>
      </header>

      {diagnostics.authorizationBootstrapOpen ? (
        <section className={calloutClass({ tone: "warn" })} role="alert">
          <h2 className="text-sm font-semibold text-ink">Authorization bootstrap warning</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Every verified Access identity currently has administrator access. Configure the
            administrator identity list before relying on role restrictions.
          </p>
        </section>
      ) : null}

      {Object.keys(diagnostics.unavailable).length > 0 ? (
        <section
          aria-label="Unavailable diagnostics sources"
          className={calloutClass({ tone: "warn" })}
          data-diagnostics-unavailable="true"
          role="status"
        >
          <h2 className="text-sm font-semibold text-ink">
            Some diagnostics inputs are unavailable
          </h2>
          <dl className="mt-2 grid gap-2 text-sm text-ink-soft">
            {Object.entries(diagnostics.unavailable).map(([key, reason]) => (
              <div key={key}>
                <dt className="inline font-mono text-xs font-semibold text-ink">
                  {eventTitle(key)}:{" "}
                </dt>
                <dd className="inline">{reason}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      <section aria-label="Pipeline total meanings" data-point-of-use-explanation="pipeline-totals">
        <div
          aria-label="Pipeline totals"
          className="grid min-w-0 grid-cols-1 divide-y divide-border border-b border-border bg-surface sm:grid-cols-2 sm:divide-x sm:divide-y-0 xl:grid-cols-5"
        >
          <StatCard
            label={`Received items matched to monitored domains (${String(diagnostics.window.days)}d)`}
            value={displayCount(diagnostics.totals.tenantAttributedReceivedPayloads)}
          />
          <StatCard
            label={diagnosticsCopy.itemsWithStoredReports}
            value={displayCount(diagnostics.totals.payloadsWithAcceptedReportChildren)}
            trend={`${diagnostics.totals.payloadAcceptanceRate.toFixed(1)}% of received items matched to monitored domains`}
          />
          <StatCard
            label="Active unresolved payloads"
            value={displayCount(diagnostics.totals.activeUnresolvedPayloads.currentWindow)}
            trend={unresolvedTrend}
            tone={
              diagnostics.totals.activeUnresolvedPayloads.currentWindow === 0 ? "neutral" : "warn"
            }
          />
          <StatCard
            label={diagnosticsCopy.reportsStored}
            value={displayCount(diagnostics.totals.acceptedReportChildren)}
          />
          <StatCard
            label="Resolved classification records"
            value={displayCount(diagnostics.totals.resolvedClassificationRecords)}
          />
        </div>
        <Explanation id="pipeline-totals-explanation" summary="What the pipeline totals mean">
          <p>
            Each received item is counted once. One item can contain several reports, so the number
            of individual reports stored can exceed the number of items that produced them. An item
            with an open issue is counted once, even if it has several records. Past resolutions are
            kept for reference and do not count as open issues.
          </p>
          <p>Receipt-boundary events are retained for 90 days.</p>
        </Explanation>
      </section>

      <header className="border-b border-border pb-3">
        <h2 className="text-md font-semibold text-ink">Recent pipeline alert deliveries</h2>
        <p className="mt-1 text-sm text-ink-soft">
          This is delivery history, not an active or resolved alert state.
        </p>
      </header>
      {diagnostics.pipelineAlertHistory.length === 0 ? (
        <section className={calloutClass()} role="status">
          <h3 className="text-sm font-semibold text-ink">No recent pipeline alert deliveries</h3>
          <p className="mt-1 text-sm text-ink-soft">
            No ingest-pipeline alert deliveries were recorded in this window.
          </p>
        </section>
      ) : (
        <TableRegion label="Scrollable recent ingest-pipeline alert deliveries table">
          <div className="min-w-[42rem]">
            <table>
              <caption>Recent ingest-pipeline alert deliveries</caption>
              <thead>
                <tr>
                  <th scope="col">Event</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Delivery</th>
                  <th scope="col">Detail</th>
                  <th scope="col">Recorded</th>
                </tr>
              </thead>
              <tbody>
                {diagnostics.pipelineAlertHistory.map((alert) => (
                  <tr key={alert.eventId}>
                    <th scope="row">{eventTitle(alert.eventType)}</th>
                    <td>
                      <AlertSeverity severity={alert.severity} />
                    </td>
                    <td>{deliveryStateLabel(alert.deliveryState)}</td>
                    <td>{alert.detail ?? "No delivery detail was retained."}</td>
                    <td>{displayTimestamp(alert.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </TableRegion>
      )}

      <div className="border-b border-border pb-3">
        <h2>Active unresolved provenance</h2>
        <p>
          Provenance is explicit receipt metadata. Unavailable is shown as unavailable and is never
          inferred from message content or MIME claims.
        </p>
      </div>
      <div className="grid min-w-0 grid-cols-1 border-b border-border sm:grid-cols-2 xl:grid-cols-4">
        <CountCategory
          title="Campaign or operator"
          value={diagnostics.activeUnresolvedByProvenance["campaign-operator"]}
        />
        <CountCategory
          title="Structurally invalid or non-report"
          value={diagnostics.activeUnresolvedByProvenance["structurally-invalid-non-report"]}
        />
        <CountCategory
          title="Standards-shaped parser or routing gap"
          value={diagnostics.activeUnresolvedByProvenance["standards-shaped-parser-routing-gap"]}
          tone="warn"
        />
        <CountCategory
          title="Unavailable"
          value={diagnostics.activeUnresolvedByProvenance.unavailable}
          tone="warn"
        />
      </div>

      <section aria-labelledby="retained-payload-classification-heading">
        <div className="border-b border-border pb-3">
          <h2 id="retained-payload-classification-heading">Retained payload classification</h2>
          <p>
            Distinct payload identities are deduplicated by digest. These categories are mutually
            exclusive and do not add lifecycle annotations into a total. Origin and authentication
            provenance are unavailable, so structure identifies a processing candidate, not a
            sender.
          </p>
        </div>
        <div className="grid min-w-0 grid-cols-1 border-b border-border sm:grid-cols-2 xl:grid-cols-5">
          <CountCategory
            title={diagnosticsCopy.noStoredReport}
            value={diagnostics.retainedPayloadClasses.standardsShapedNoStoredChild}
            tone="warn"
          />
          <CountCategory
            title="Past processing records for stored reports"
            value={diagnostics.retainedPayloadClasses.acceptedChildLifecycleHistory}
          />
          <CountCategory
            title="Explicit hardening rejection"
            value={diagnostics.retainedPayloadClasses.explicitHardeningRejections}
            tone="warn"
          />
          <CountCategory
            title="Attachment-free or non-report"
            value={diagnostics.retainedPayloadClasses.attachmentFreeOrNonReport}
          />
          <CountCategory
            title="Opaque retry or unavailable"
            value={diagnostics.retainedPayloadClasses.opaqueRetryOrUnavailable}
            tone="warn"
          />
        </div>
      </section>

      <div className="border-b border-border pb-3">
        <h2>Lifecycle annotations</h2>
        <p>These annotations can overlap. They do not form a grand total.</p>
      </div>
      <div className="grid min-w-0 grid-cols-1 border-b border-border sm:grid-cols-2 xl:grid-cols-3">
        <CountCategory
          title="Deduplicated payloads"
          value={diagnostics.lifecycleAnnotations.deduplicatedPayloads}
        />
        <CountCategory
          title="Dead-lettered payloads"
          value={diagnostics.lifecycleAnnotations.deadLetteredPayloads}
          tone="warn"
        />
        <CountCategory
          title="External dependency failure payloads"
          value={diagnostics.lifecycleAnnotations.externalDependencyFailurePayloads}
          tone="warn"
        />
      </div>

      <DeadLetters />
      <section
        aria-labelledby="pipeline-throughput-heading"
        data-point-of-use-explanation="pipeline-throughput-states"
      >
        <div className="border-b border-border pb-3">
          <h2 id="pipeline-throughput-heading">Pipeline throughput</h2>
        </div>
        <Explanation id="throughput-state-explanation" summary="What each throughput state means">
          <p>
            Observed means stored parsed reports were measured for the domain in this window.
            Expected absence means the domain is inactive and no reports are expected. Unknown means
            zero parsed reports were stored for an active domain or the pipeline lacks enough
            evidence to decide; it is never treated as a healthy result.
          </p>
        </Explanation>
        <V2Tabs className="min-w-0 flex-col" value={tab} onValueChange={setTab}>
          <TabsList
            aria-label="Pipeline throughput grouping"
            className="w-full justify-start border-b border-border"
            variant="line"
          >
            <TabsTrigger aria-controls="reporter-panel" id="reporter-tab" value="reporter">
              By reporter
            </TabsTrigger>
            <TabsTrigger aria-controls="domain-panel" id="domain-tab" value="domain">
              By domain
            </TabsTrigger>
          </TabsList>
          <TabsContent
            aria-labelledby="reporter-tab"
            id="reporter-panel"
            keepMounted
            value="reporter"
          >
            <ThroughputTable
              caption={`Pipeline throughput by reporter, last ${String(diagnostics.window.days)} days`}
              heading="Reporter"
              rows={diagnostics.throughput.byReporter}
            />
          </TabsContent>
          <TabsContent aria-labelledby="domain-tab" id="domain-panel" keepMounted value="domain">
            <p className="mt-3 text-sm text-ink-soft">
              By domain counts stored parsed reports only, not raw arrivals at ingest. Per-domain
              receipt and triage counts are unavailable here; open{" "}
              <a
                className="font-medium text-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                href="/reports"
              >
                Reports → Needs triage
              </a>{" "}
              for domain-attributed triage rows.
            </p>
            <ThroughputTable
              caption={`Pipeline throughput by domain, last ${String(diagnostics.window.days)} days`}
              heading="Domain"
              rows={diagnostics.throughput.byDomain}
              showState
            />
          </TabsContent>
        </V2Tabs>
      </section>
    </section>
  );
}

function DeadLetters() {
  const announce = useStatusAnnouncement();
  const [open, setOpen] = useState(false);
  const [before, setBefore] = useState(0);
  const [selected, setSelected] = useState(0);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const load = useCallback(
    (signal) => {
      if (selected)
        return requestData(`/api/v1/diagnostics/dead-letters/${selected}`, {
          signal,
          validate: (data) => data?.deadLetter?.id === selected,
        });
      return requestData(
        before
          ? `/api/v1/diagnostics/dead-letters?before=${before}`
          : "/api/v1/diagnostics/dead-letters",
        {
          signal,
          validate: (data) => Array.isArray(data?.deadLetters),
        },
      );
    },
    [selected, before],
  );
  const state = useLoad(open ? load : null);
  const item = state.data?.deadLetter;
  async function replay() {
    if (!item?.canReplay || sending) return;
    setSending(true);
    let message;
    try {
      await requestData(`/api/v1/diagnostics/dead-letters/${selected}/replay`, {
        method: "POST",
        validate: (data) => data?.queued === true,
      });
      message = "Replay queued. Refresh to check whether processing succeeded.";
      setSelected(0);
    } catch {
      message = "Could not queue the replay. Refresh and check the archive status.";
      state.retry();
    } finally {
      setSending(false);
    }
    setNotice(message);
    announce(message);
  }
  if (!open)
    return (
      <div>
        <Button onClick={() => setOpen(true)}>Review unresolved dead letters (admin)</Button>
      </div>
    );
  return (
    <section aria-label="Unresolved dead letters" className="grid min-w-0 gap-3">
      <h2>Unresolved dead letters</h2>
      <p>All unresolved items for this tenant, including those outside the diagnostics window.</p>
      {notice && <p>{notice}</p>}
      {state.status === "loading" && <RouteLoadingState label="Loading dead letters" />}
      {state.status === "error" && <p role="alert">{state.detail}</p>}
      {item && (
        <div className="grid gap-2">
          <h3>Dead letter {item.id}</h3>
          <p>
            {formatOperatorTimestamp(item.failedAt)} · {item.errorCode} · Attempts: {item.attempts}
          </p>
          <p>
            {!item.retained
              ? "Archive no longer retained."
              : item.status === "requested"
                ? "Replay requested."
                : item.canReplay
                  ? "Replay sends this archived payload through processing again."
                  : "Archive metadata unavailable or inconsistent."}
          </p>
          <div>
            <Button disabled={sending || !item.canReplay} onClick={replay}>
              Replay this item
            </Button>
          </div>
        </div>
      )}
      {state.data?.deadLetters?.length === 0 && <p>No unresolved items on this page.</p>}
      {state.data?.deadLetters?.map((row) => (
        <div key={row.id} className="flex flex-wrap items-center gap-3 border-b border-border pb-2">
          <Button
            onClick={() => {
              setSelected(row.id);
              setNotice("");
            }}
          >
            Inspect {row.id}
          </Button>
          <span>
            {formatOperatorTimestamp(row.failedAt)} · {row.errorCode} · Attempts: {row.attempts} ·{" "}
            {row.retained ? "Archive retained" : "Archive gone"} · {row.status}
          </span>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        {selected !== 0 && (
          <Button disabled={sending} onClick={() => setSelected(0)}>
            Back to list
          </Button>
        )}
        {!selected && before !== 0 && <Button onClick={() => setBefore(0)}>Newest items</Button>}
        {state.data?.next && (
          <Button onClick={() => setBefore(state.data.next)}>Older items</Button>
        )}
        <Button
          disabled={sending}
          onClick={() => {
            setNotice("");
            state.retry();
          }}
        >
          Refresh
        </Button>
      </div>
    </section>
  );
}

function CountCategory({ title, value, tone = "neutral" }) {
  return (
    <section className="min-w-0 border-b border-border bg-surface px-6 py-4">
      <h3 className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        {title}
      </h3>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-ink">{displayCount(value)}</p>
      {tone === "warn" && value !== 0 ? <StatusWord note="Needs review" status="warn" /> : null}
    </section>
  );
}

function ThroughputTable({ caption, heading, rows, showState = false }) {
  if (rows.length === 0) {
    return (
      <EmptyState title={`No ${heading.toLowerCase()} throughput was measured`}>
        <p>
          No grouped pipeline measurements are available for this window. This is absence of
          evidence, not a zero-volume claim.
        </p>
      </EmptyState>
    );
  }
  return (
    <TableRegion label="Scrollable pipeline throughput table">
      <div>
        <table>
          <caption>{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{heading}</th>
              {showState ? <th scope="col">State</th> : null}
              <th scope="col">Received</th>
              <th scope="col">Parsed</th>
              <th scope="col">Deduped</th>
              <th scope="col">Failed</th>
              <th scope="col">Unknown</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  {row.label ?? <code>{row.key}</code>}
                  {row.detail === null ? null : (
                    <small className="ml-1 text-xs text-ink-muted"> {row.detail}</small>
                  )}
                </th>
                {showState ? (
                  <td>
                    <ThroughputState state={row.state} />
                  </td>
                ) : null}
                <td>{displayCount(row.received)}</td>
                <td>{displayCount(row.parsed)}</td>
                <td>{displayCount(row.deduped)}</td>
                <td>{displayCount(row.failed)}</td>
                <td>{displayCount(row.unknown)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </TableRegion>
  );
}

function ThroughputState({ state }) {
  if (state === "expected-empty") {
    return <StatusPill tone="neutral">Expected absence</StatusPill>;
  }
  if (state === "unknown") {
    return <StatusPill tone="neutral">Unknown</StatusPill>;
  }
  return <StatusPill tone="success">Observed</StatusPill>;
}

function EmptyState({ title, children }) {
  return (
    <section className={calloutClass({ className: "mt-4" })} role="status">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <div className="mt-1 text-sm text-ink-soft">{children}</div>
    </section>
  );
}

function Explanation({ id, summary, children }) {
  return (
    <details className="border-b border-border bg-surface px-6 py-3 text-sm text-ink-soft" id={id}>
      <summary className="cursor-pointer font-medium text-ink">{summary}</summary>
      <div className="grid gap-3 pt-3">{children}</div>
    </details>
  );
}

function StatCard({ label, value, trend = undefined, tone = "neutral" }) {
  const toneClass =
    tone === "warn" ? "border-l-2 border-warn" : tone === "fail" ? "border-l-2 border-fail" : "";
  return (
    <div className={toneClass === "" ? "contents" : `min-w-0 ${toneClass}`} data-stat-tone={tone}>
      <StatStrip className="contents" stats={[{ label, value, note: trend }]} />
    </div>
  );
}

function StatusPill({ tone = "neutral", children }) {
  if (tone === "success") {
    return <StatusWord data-v2-status-word="diagnostics" note={children} status="ok" />;
  }
  if (tone === "warn") {
    return <StatusWord data-v2-status-word="diagnostics" note={children} status="warn" />;
  }
  if (tone === "ember") {
    return <StatusWord data-v2-status-word="diagnostics" note={children} status="fail" />;
  }
  return <StatusWord data-v2-status-word="diagnostics" status="info" label={children} />;
}

function TableRegion({ label, children }) {
  return (
    <div
      aria-label={label}
      className="mt-4 w-full max-w-full overflow-x-auto focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&_table]:min-w-[42rem] [&_table]:w-full [&_table]:border-collapse [&_table]:text-ink-soft [&_caption]:sr-only [&_thead]:text-left [&_thead]:text-xs [&_thead]:font-medium [&_thead]:text-ink-muted [&_thead_th]:text-ink-muted [&_tbody_th]:text-ink [&_tbody_tr]:border-b [&_tbody_tr]:border-border [&_tbody_tr:last-child]:border-b-0 [&_th]:h-8 [&_th]:px-2 [&_th]:text-left [&_th]:font-medium [&_td]:h-9 [&_td]:px-2 [&_td]:text-sm"
      role="region"
      tabIndex={0}
    >
      {children}
    </div>
  );
}

function AlertSeverity({ severity }) {
  if (severity === "critical") {
    return <StatusWord data-v2-status-word="diagnostics" note="Critical" status="fail" />;
  }
  if (severity === "warn") {
    return <StatusWord data-v2-status-word="diagnostics" note="Warn" status="warn" />;
  }
  return <StatusPill tone="neutral">Info</StatusPill>;
}

function displayCount(value) {
  return value === null ? "Unknown" : value.toLocaleString("en-GB");
}

function displayTimestamp(value) {
  if (value === null) return "Unknown";
  return formatOperatorTimestamp(value);
}

function eventTitle(value) {
  return value
    .trim()
    .replace(/[_-]+/gu, " ")
    .replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}

function deliveryStateLabel(value) {
  return value.replace(/-/gu, " ").replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}

function unresolvedPayloadTrend(diagnostics) {
  const { currentWindow, previousWindow } = diagnostics.totals.activeUnresolvedPayloads;
  if (currentWindow === null || previousWindow === null) {
    return "Comparison with the previous receipt window is unavailable";
  }
  if (currentWindow < previousWindow) {
    return `Down from ${String(previousWindow)} in the previous receipt window`;
  }
  if (currentWindow > previousWindow) {
    return `Up from ${String(previousWindow)} in the previous receipt window`;
  }
  return `No change from the previous receipt window`;
}

function isDiagnostics(value) {
  return (
    isObject(value) &&
    typeof value.authorizationBootstrapOpen === "boolean" &&
    isWindow(value.window) &&
    isTotals(value.totals) &&
    isProvenance(value.activeUnresolvedByProvenance) &&
    isLifecycleAnnotations(value.lifecycleAnnotations) &&
    isRetainedPayloadClasses(value.retainedPayloadClasses) &&
    Array.isArray(value.pipelineAlertHistory) &&
    value.pipelineAlertHistory.every(isPipelineAlertDelivery) &&
    isUnavailable(value.unavailable) &&
    isObject(value.throughput) &&
    Array.isArray(value.throughput.byReporter) &&
    value.throughput.byReporter.every(isThroughputRow) &&
    Array.isArray(value.throughput.byDomain) &&
    value.throughput.byDomain.every(isThroughputRow)
  );
}

function isWindow(value) {
  return (
    isObject(value) &&
    Number.isSafeInteger(value.days) &&
    value.days > 0 &&
    validTimestamp(value.from) &&
    validTimestamp(value.to) &&
    Date.parse(value.from) <= Date.parse(value.to)
  );
}

function isTotals(value) {
  return (
    isObject(value) &&
    nullableCount(value.tenantAttributedReceivedPayloads) &&
    nullableCount(value.payloadsWithAcceptedReportChildren) &&
    typeof value.payloadAcceptanceRate === "number" &&
    Number.isFinite(value.payloadAcceptanceRate) &&
    value.payloadAcceptanceRate >= 0 &&
    value.payloadAcceptanceRate <= 100 &&
    isObject(value.activeUnresolvedPayloads) &&
    nullableCount(value.activeUnresolvedPayloads.currentWindow) &&
    nullableCount(value.activeUnresolvedPayloads.previousWindow) &&
    nullableCount(value.acceptedReportChildren) &&
    nullableCount(value.resolvedClassificationRecords)
  );
}

function isProvenance(value) {
  return (
    isObject(value) &&
    nullableCount(value["campaign-operator"]) &&
    nullableCount(value["structurally-invalid-non-report"]) &&
    nullableCount(value["standards-shaped-parser-routing-gap"]) &&
    nullableCount(value.unavailable)
  );
}

function isLifecycleAnnotations(value) {
  return (
    isObject(value) &&
    nullableCount(value.deduplicatedPayloads) &&
    nullableCount(value.deadLetteredPayloads) &&
    nullableCount(value.externalDependencyFailurePayloads)
  );
}

function isRetainedPayloadClasses(value) {
  return (
    isObject(value) &&
    nullableCount(value.standardsShapedNoStoredChild) &&
    nullableCount(value.acceptedChildLifecycleHistory) &&
    nullableCount(value.explicitHardeningRejections) &&
    nullableCount(value.attachmentFreeOrNonReport) &&
    nullableCount(value.opaqueRetryOrUnavailable)
  );
}

function isPipelineAlertDelivery(value) {
  return (
    isObject(value) &&
    Number.isSafeInteger(value.eventId) &&
    value.eventId > 0 &&
    nonEmptyString(value.eventType) &&
    alertSeverities.has(value.severity) &&
    (value.detail === null || typeof value.detail === "string") &&
    validTimestamp(value.createdAt) &&
    deliveryStates.has(value.deliveryState)
  );
}

function isUnavailable(value) {
  return (
    isObject(value) &&
    Object.values(value).every((reason) => typeof reason === "string" && reason.trim() !== "")
  );
}

function isThroughputRow(value) {
  return (
    isObject(value) &&
    nonEmptyString(value.key) &&
    (value.label === null || nonEmptyString(value.label)) &&
    throughputStates.has(value.state) &&
    nullableCount(value.received) &&
    nullableCount(value.parsed) &&
    nullableCount(value.deduped) &&
    nullableCount(value.failed) &&
    nullableCount(value.unknown) &&
    (value.detail === null || nonEmptyString(value.detail))
  );
}

function nullableCount(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
