import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  Explanation,
  LoadingState,
  Panel,
  StatCard,
  StatusPill,
  TabPanel,
  Tabs,
} from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

const alertSeverities = new Set(["warn", "critical", "info"]);
const deliveryStates = new Set(["pending", "delivered", "digested", "failed"]);
const throughputStates = new Set(["observed", "expected-empty", "unknown"]);

export async function loadDiagnostics(request = defaultFetch, signal = undefined) {
  const response = await request("/api/v1/diagnostics", {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  const diagnostics = body?.data?.diagnostics;
  if (!response.ok || body?.status !== "ok" || !isDiagnostics(diagnostics)) {
    throw new Error(
      body?.error?.message ??
        (response.ok
          ? "The diagnostics response was invalid."
          : `The request failed with ${response.status}.`),
    );
  }
  return diagnostics;
}

export default function DiagnosticsPage() {
  const [state, setState] = useState({ status: "loading" });
  const refresh = useCallback(async (signal) => {
    setState({ status: "loading" });
    try {
      setState({
        status: "ready",
        diagnostics: await loadDiagnostics(defaultFetch, signal),
      });
    } catch (error) {
      if (error?.name === "AbortError") return;
      setState({
        status: "error",
        detail:
          error instanceof Error ? error.message : "Pipeline diagnostics could not be loaded.",
      });
    }
  }, []);
  useEffect(() => {
    const controller = new globalThis.AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  if (state.status === "loading") {
    return (
      <div data-screen="diagnostics">
        <LoadingState count={5} label="Loading pipeline diagnostics" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div data-screen="diagnostics">
        <ErrorState
          title="Pipeline diagnostics could not load"
          action={<Button onClick={() => void refresh()}>Try again</Button>}
        >
          <p>{state.detail}</p>
        </ErrorState>
      </div>
    );
  }
  return <DiagnosticsView diagnostics={state.diagnostics} />;
}

export function DiagnosticsView({ diagnostics }) {
  const [tab, setTab] = useState("reporter");
  const unresolvedTrend = unresolvedPayloadTrend(diagnostics);
  return (
    <div data-screen="diagnostics">
      <header className="page-heading">
        <h1>Diagnostics</h1>
        <p>
          How reliably reports are arriving and being processed, across every monitored domain. This
          is pipeline health, not domain compliance. See Assessments for that.
        </p>
      </header>

      {diagnostics.authorizationBootstrapOpen ? (
        <Panel variant="warning" role="alert" aria-label="Authorization bootstrap warning">
          <h2>Authorization bootstrap warning</h2>
          <p>
            Every verified Access identity currently has administrator access. Configure the
            administrator identity list before relying on role restrictions.
          </p>
        </Panel>
      ) : null}

      <section aria-label="Pipeline total meanings" data-point-of-use-explanation="pipeline-totals">
        <div className="state-grid" aria-label="Pipeline totals">
          <StatCard
            label={`Received items matched to monitored domains (${String(diagnostics.window.days)}d)`}
            value={displayCount(diagnostics.totals.tenantAttributedReceivedPayloads)}
          />
          <StatCard
            label="Payloads with accepted report children"
            value={displayCount(diagnostics.totals.payloadsWithAcceptedReportChildren)}
            trend={`${diagnostics.totals.payloadAcceptanceRate.toFixed(1)}% of tenant-attributed payloads`}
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
            label="Accepted report children"
            value={displayCount(diagnostics.totals.acceptedReportChildren)}
          />
          <StatCard
            label="Resolved classification records"
            value={displayCount(diagnostics.totals.resolvedClassificationRecords)}
          />
        </div>
        <Explanation id="pipeline-totals-explanation" summary="What the pipeline totals mean">
          <p>
            A tenant-attributed received payload is one distinct retained receipt identity. A
            payload with accepted report children produced at least one stored report child;
            accepted report children counts those children separately. Active unresolved payloads
            have at least one unresolved classification and are counted once even when several
            lifecycle rows exist. Resolved classification records are retained history and never
            inflate the active total.
          </p>
          <p>Receipt-boundary events are retained for 90 days.</p>
        </Explanation>
      </section>

      <div className="page-section-heading">
        <h2>Recent pipeline alert deliveries</h2>
        <p>This is delivery history, not an active or resolved alert state.</p>
      </div>
      {diagnostics.pipelineAlertHistory.length === 0 ? (
        <Panel>
          <StatusPill tone="neutral">No recent pipeline alert deliveries</StatusPill>
          <p>No ingest-pipeline alert deliveries were recorded in this window.</p>
        </Panel>
      ) : (
        <Panel variant="flush">
          <div
            className="table-scroll"
            tabIndex={0}
            aria-label="Scrollable recent ingest-pipeline alert deliveries table"
          >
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
                      <StatusPill
                        tone={
                          alert.severity === "critical"
                            ? "ember"
                            : alert.severity === "warn"
                              ? "warn"
                              : "neutral"
                        }
                      >
                        {eventSeverityLabel(alert.severity)}
                      </StatusPill>
                    </td>
                    <td>{deliveryStateLabel(alert.deliveryState)}</td>
                    <td>{alert.detail ?? "No delivery detail was retained."}</td>
                    <td>{displayTimestamp(alert.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <div className="page-section-heading">
        <h2>Active unresolved provenance</h2>
        <p>
          Provenance is explicit receipt metadata. Unavailable is shown as unavailable and is never
          inferred from message content or MIME claims.
        </p>
      </div>
      <div className="state-grid">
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
        <div className="page-section-heading">
          <h2 id="retained-payload-classification-heading">Retained payload classification</h2>
          <p>
            Distinct payload identities are deduplicated by digest. These categories are mutually
            exclusive and do not add lifecycle annotations into a total. Origin and authentication
            provenance are unavailable, so structure identifies a processing candidate, not a
            sender.
          </p>
        </div>
        <div className="state-grid">
          <CountCategory
            title="Standards-shaped, no stored child"
            value={diagnostics.retainedPayloadClasses.standardsShapedNoStoredChild}
            tone="warn"
          />
          <CountCategory
            title="Accepted-child lifecycle history"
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

      <div className="page-section-heading">
        <h2>Lifecycle annotations</h2>
        <p>These annotations can overlap. They do not form a grand total.</p>
      </div>
      <div className="state-grid">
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

      <section
        aria-labelledby="pipeline-throughput-heading"
        data-point-of-use-explanation="pipeline-throughput-states"
      >
        <div className="page-section-heading">
          <h2 id="pipeline-throughput-heading">Pipeline throughput</h2>
        </div>
        <Explanation id="throughput-state-explanation" summary="What each throughput state means">
          <p>
            Observed means report activity was measured for the domain in this window. Expected
            absence means no reports were measured and the domain is not yet expected to send them.
            Unknown means the pipeline lacks enough evidence to decide; it is never treated as a
            healthy result.
          </p>
        </Explanation>
        <Tabs
          label="Pipeline throughput grouping"
          tabs={[
            { id: "reporter", label: "By reporter" },
            { id: "domain", label: "By domain" },
          ]}
          activeId={tab}
          onChange={setTab}
        />
        <TabPanel id="reporter" activeId={tab}>
          <ThroughputTable
            caption={`Pipeline throughput by reporter, last ${String(diagnostics.window.days)} days`}
            heading="Reporter"
            rows={diagnostics.throughput.byReporter}
          />
        </TabPanel>
        <TabPanel id="domain" activeId={tab}>
          <ThroughputTable
            caption={`Pipeline throughput by domain, last ${String(diagnostics.window.days)} days`}
            heading="Domain"
            rows={diagnostics.throughput.byDomain}
            showState
          />
        </TabPanel>
      </section>
    </div>
  );
}

function CountCategory({ title, value, tone = "neutral" }) {
  return (
    <Panel>
      <StatusPill tone={tone}>{title}</StatusPill>
      <p className="stat-card-value">{displayCount(value)}</p>
    </Panel>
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
    <Panel variant="flush">
      <div
        className="table-scroll"
        tabIndex={0}
        aria-label={`Scrollable ${heading.toLowerCase()} throughput table`}
      >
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
                  {row.detail === null ? null : <small className="muted"> {row.detail}</small>}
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
    </Panel>
  );
}

function ThroughputState({ state }) {
  if (state === "expected-empty") {
    return <StatusPill tone="neutral">Expected absence</StatusPill>;
  }
  if (state === "unknown") {
    return <StatusPill tone="warn">Unknown</StatusPill>;
  }
  return <StatusPill tone="success">Observed</StatusPill>;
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

function eventSeverityLabel(value) {
  return value === "critical" ? "Critical" : value === "warn" ? "Warn" : "Info";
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
