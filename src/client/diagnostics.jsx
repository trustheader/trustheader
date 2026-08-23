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

const alertKinds = new Set(["absence", "unknown-spike", "dlq-spike"]);
const alertSeverities = new Set(["warn", "critical"]);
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
  const failedTrend = failureTrend(diagnostics);
  return (
    <div data-screen="diagnostics">
      <header className="page-heading">
        <h1>Diagnostics</h1>
        <p>
          How reliably reports are arriving and being processed, across every monitored domain. This
          is pipeline health, not domain compliance. See Assessments for that.
        </p>
      </header>

      <section aria-label="Pipeline total meanings" data-point-of-use-explanation="pipeline-totals">
        <div className="state-grid" aria-label="Pipeline totals">
          <StatCard
            label={`Reports received (${String(diagnostics.window.days)}d)`}
            value={displayCount(diagnostics.totals.received)}
            trend={diagnostics.unavailable.received ?? null}
          />
          <StatCard
            label="Parsed reports"
            value={displayCount(diagnostics.totals.parsed)}
            trend={
              diagnostics.unavailable.parsedRate ??
              (diagnostics.totals.parsedRate === null
                ? null
                : `${diagnostics.totals.parsedRate.toFixed(1)}% of received`)
            }
          />
          <StatCard label="Deduped" value={displayCount(diagnostics.totals.deduped)} />
          <StatCard
            label="Failed"
            value={displayCount(diagnostics.totals.failed)}
            trend={failedTrend}
            tone={
              diagnostics.totals.failed === null || diagnostics.totals.failed === 0
                ? "neutral"
                : "warn"
            }
          />
          <StatCard label="Unknown format" value={displayCount(diagnostics.totals.unknown)} />
        </div>
        <Explanation id="pipeline-totals-explanation" summary="What the pipeline totals mean">
          <p>
            Received is everything accepted at the reporting boundary. Parsed items became usable
            evidence for a monitored domain. Deduped items repeated evidence already counted. Failed
            items encountered a processing error, while unknown-format items arrived in a shape the
            service could not identify. Unknown means the figure could not be measured, not zero.
          </p>
          <p>Receipt-boundary events are retained for 90 days.</p>
        </Explanation>
      </section>

      <div className="page-section-heading">
        <h2>Pipeline alerts</h2>
      </div>
      {diagnostics.alerts.length === 0 ? (
        <Panel>
          <StatusPill tone={diagnostics.unavailable.alerts === undefined ? "success" : "warn"}>
            {diagnostics.unavailable.alerts === undefined
              ? "No pipeline alerts are active"
              : "Pipeline alert state is unavailable"}
          </StatusPill>
          <p>
            {diagnostics.unavailable.alerts ??
              "No measured absence, unknown-format spike or dead-letter spike is firing in this window."}
          </p>
        </Panel>
      ) : (
        <Panel variant="flush">
          <div
            className="table-scroll"
            tabIndex={0}
            aria-label="Scrollable active ingest-pipeline alerts table"
          >
            <table>
              <caption>Active ingest-pipeline alerts</caption>
              <thead>
                <tr>
                  <th scope="col">Condition</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Evidence</th>
                  <th scope="col">Observed</th>
                </tr>
              </thead>
              <tbody>
                {diagnostics.alerts.map((alert) => (
                  <tr key={alert.id}>
                    <th scope="row">{alert.title}</th>
                    <td>
                      <StatusPill tone={alert.severity === "critical" ? "ember" : "warn"}>
                        {alert.severity === "critical" ? "Critical" : "Warn"}
                      </StatusPill>
                    </td>
                    <td>{alert.detail}</td>
                    <td>{displayTimestamp(alert.occurredAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <div className="page-section-heading">
        <h2>Failures by category</h2>
        <p>
          Malformed input, internal faults and external dependencies remain distinct because they
          require different operational responses.
        </p>
      </div>
      <div className="state-grid">
        <FailureCategory title="Malformed input" value={diagnostics.failureCategories.malformed}>
          The payload itself did not parse. Expected at volume; never treated as an internal fault.
        </FailureCategory>
        <FailureCategory
          title="Internal failure"
          value={diagnostics.failureCategories.internal}
          tone="ember"
        >
          Processing code faulted. This is the category that pages on-call.
        </FailureCategory>
        <FailureCategory
          title="External dependency"
          value={diagnostics.failureCategories.externalDependency}
          tone="warn"
          unavailableReason={diagnostics.unavailable.externalDependency}
        >
          A bounded upstream operation did not complete and was retried.
        </FailureCategory>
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

function FailureCategory({
  title,
  value,
  tone = "neutral",
  unavailableReason = undefined,
  children,
}) {
  return (
    <Panel>
      <StatusPill tone={tone}>{title}</StatusPill>
      <p className="stat-card-value">{displayCount(value)}</p>
      <p>{children}</p>
      {unavailableReason === undefined ? null : <p className="muted">{unavailableReason}</p>}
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
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value));
}

function failureTrend(diagnostics) {
  const { failed, previousFailed } = diagnostics.totals;
  if (failed === null || previousFailed === null) return null;
  if (failed < previousFailed) {
    return `Down from ${String(previousFailed)} in the previous window`;
  }
  if (failed > previousFailed) {
    return `Up from ${String(previousFailed)} in the previous window`;
  }
  return `No change from the previous window`;
}

function isDiagnostics(value) {
  return (
    isObject(value) &&
    isWindow(value.window) &&
    isTotals(value.totals) &&
    Array.isArray(value.alerts) &&
    value.alerts.every(isPipelineAlert) &&
    isFailureCategories(value.failureCategories) &&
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
    nullableCount(value.received) &&
    nullableCount(value.parsed) &&
    (value.parsedRate === null ||
      (typeof value.parsedRate === "number" &&
        Number.isFinite(value.parsedRate) &&
        value.parsedRate >= 0 &&
        value.parsedRate <= 100)) &&
    nullableCount(value.deduped) &&
    nullableCount(value.failed) &&
    nullableCount(value.previousFailed) &&
    nullableCount(value.unknown)
  );
}

function isPipelineAlert(value) {
  return (
    isObject(value) &&
    nonEmptyString(value.id) &&
    alertKinds.has(value.kind) &&
    alertSeverities.has(value.severity) &&
    nonEmptyString(value.title) &&
    nonEmptyString(value.detail) &&
    (value.occurredAt === null || validTimestamp(value.occurredAt))
  );
}

function isFailureCategories(value) {
  return (
    isObject(value) &&
    nullableCount(value.malformed) &&
    nullableCount(value.internal) &&
    nullableCount(value.externalDependency)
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
