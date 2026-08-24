import { useCallback, useEffect, useRef, useState } from "react";

import AssessmentSurface from "../features/assessments/assessment-surface.jsx";
import { resolveSenderOnboarding } from "../features/sources/onboarding";
import SourceDrilldown from "../features/sources/source-drilldown.jsx";
import SourceInventory from "../features/sources/source-inventory.jsx";
import { TlsRptAnalyticsView } from "../features/tls/analytics-view";
import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  Explanation,
  LoadingState,
  Panel,
  StatusPill,
} from "./design-system.jsx";
import ReportsPage from "./reports.jsx";
import {
  SourceClassificationGuidance,
  SourceInventoryRegion,
  updateSenderOnboarding,
  updateSourceDecision,
  updateSourceDecisions,
} from "./sources.jsx";

export function ReportSurfacePage({ search = "" }) {
  const policyDomain = parameter(search, "policyDomain");
  const filters = reportFilters(search, policyDomain);
  const path = policyDomain === null ? null : reportSurfacePath(filters);
  const state = useSurface(path);
  const reportIndex = useSurface(policyDomain === null ? null : reportCollectionPath(policyDomain));
  const domains = useSurface("/api/v1/domains");
  const [importOutcomes, setImportOutcomes] = useState([]);
  const [importBusy, setImportBusy] = useState(false);
  const importBusyRef = useRef(false);
  const importSequence = useRef(0);
  const [reprocessingReportId, setReprocessingReportId] = useState(null);
  const reprocessingReportIdRef = useRef(null);
  const [reprocessResults, setReprocessResults] = useState({});
  const importFiles = useCallback(
    async (selectedFiles) => {
      if (policyDomain === null || importBusyRef.current) return;
      const files = [...selectedFiles];
      if (files.length === 0) return;
      const entries = files.map((file) => ({
        id: `report-import-${String((importSequence.current += 1))}`,
        policyDomain,
        fileName: file.name,
        file,
        state: "pending",
      }));
      setImportOutcomes((current) => [...entries, ...current]);
      importBusyRef.current = true;
      setImportBusy(true);
      try {
        for (const entry of entries) {
          const contentType = contentTypeForReportFile(entry.file);
          if (contentType === null) {
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "rejected",
              reason: "Choose a supported report file type.",
            });
            continue;
          }
          try {
            const outcome = await importReportFile(
              policyDomain,
              entry.file,
              defaultFetch,
              contentType,
            );
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "complete",
              outcome,
            });
          } catch (error) {
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "rejected",
              reason:
                error instanceof Error ? error.message : "The report file could not be submitted.",
            });
          }
        }
      } finally {
        importBusyRef.current = false;
        setImportBusy(false);
      }
    },
    [policyDomain],
  );
  const reprocessReport = useCallback(async (report) => {
    if (
      reprocessingReportIdRef.current !== null ||
      !Number.isSafeInteger(report.id) ||
      report.id < 1
    ) {
      return;
    }
    reprocessingReportIdRef.current = report.id;
    setReprocessingReportId(report.id);
    try {
      const outcome = await reprocessArchivedReport(report.id);
      setReprocessResults((current) => ({
        ...current,
        [report.id]: { state: "complete", outcome },
      }));
    } catch (error) {
      setReprocessResults((current) => ({
        ...current,
        [report.id]: {
          state: "rejected",
          reason:
            error instanceof Error
              ? error.message
              : "The archived report could not be queued for reprocessing.",
        },
      }));
    } finally {
      reprocessingReportIdRef.current = null;
      setReprocessingReportId(null);
    }
  }, []);
  if (policyDomain === null) {
    return <DomainSelection surface="Reports" path="/reports" state={domains} />;
  }
  if (state.status !== "ready") {
    return (
      <>
        <DomainSelection
          surface="Reports"
          path="/reports"
          policyDomain={policyDomain}
          state={domains}
        />
        <SurfaceState state={state} />
      </>
    );
  }
  return (
    <>
      <DomainSelection
        surface="Reports"
        path="/reports"
        policyDomain={policyDomain}
        state={domains}
      />
      <ReportSurfaceGuidance />
      <ReportsPage
        policyDomain={policyDomain}
        filters={filters}
        reports={state.data.reports}
        failureReports={state.data.failureReports}
        failureReportPrivacy={state.data.failureReportPrivacy}
        triageItems={state.data.triageItems}
        sourceVolume={state.data.sourceVolume}
        alignment={state.data.alignment}
        importOutcomes={importOutcomes.filter((entry) => entry.policyDomain === policyDomain)}
        importBusy={importBusy}
        onImportFiles={importFiles}
        onReprocess={reprocessReport}
        reprocessingReportId={reprocessingReportId}
        reprocessResults={reprocessResults}
        reportIndex={reportIndex}
      />
    </>
  );
}

const reportMediaTypes = new Set([
  "message/rfc822",
  "application/gzip",
  "application/zip",
  "application/xml",
  "text/xml",
  "application/json",
]);

const reportExtensionMediaTypes = new Map([
  ["eml", "message/rfc822"],
  ["gz", "application/gzip"],
  ["gzip", "application/gzip"],
  ["zip", "application/zip"],
  ["xml", "application/xml"],
  ["json", "application/json"],
]);

export function contentTypeForReportFile(file) {
  const declared = file.type.trim().toLowerCase();
  if (reportMediaTypes.has(declared)) return declared;
  const separator = file.name.lastIndexOf(".");
  if (separator < 0) return null;
  return reportExtensionMediaTypes.get(file.name.slice(separator + 1).toLowerCase()) ?? null;
}

export async function importReportFile(
  policyDomain,
  file,
  request = defaultFetch,
  contentType = contentTypeForReportFile(file),
) {
  if (contentType === null) {
    throw new Error("Choose a supported report file type.");
  }
  const parameters = new globalThis.URLSearchParams({ policyDomain });
  const response = await request(`/api/v1/reports/import?${parameters}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": contentType,
    },
    body: file,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const outcome = body.data?.import;
  if (!isImportOutcome(outcome)) {
    throw new Error("The import response was invalid.");
  }
  return outcome;
}

export async function reprocessArchivedReport(reportId, request = defaultFetch) {
  const response = await request("/api/v1/reports/reprocess", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ reportId }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const outcome = body.data?.import;
  if (!isImportOutcome(outcome) || outcome.source !== "archive-reprocess") {
    throw new Error("The reprocess response was invalid.");
  }
  return outcome;
}

function replaceImportOutcome(setOutcomes, id, replacement) {
  setOutcomes((current) =>
    current.map((entry) =>
      entry.id === id ? { ...entry, ...replacement, file: undefined } : entry,
    ),
  );
}

function isImportOutcome(value) {
  if (value === null || typeof value !== "object") return false;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "detectedFormat,objectKey,queued,rawSize,rejectedReason,sha256,source") {
    return false;
  }
  const reportTypes = new Set(["dmarc-aggregate", "dmarc-failure", "tlsrpt", "unknown"]);
  return (
    (value.source === "operator-upload" || value.source === "archive-reprocess") &&
    typeof value.objectKey === "string" &&
    value.objectKey.length > 0 &&
    reportTypes.has(value.detectedFormat) &&
    Number.isSafeInteger(value.rawSize) &&
    value.rawSize >= 0 &&
    typeof value.sha256 === "string" &&
    /^[0-9a-f]{64}$/u.test(value.sha256) &&
    typeof value.queued === "boolean" &&
    (value.queued
      ? value.rejectedReason === null
      : typeof value.rejectedReason === "string" && value.rejectedReason.length > 0)
  );
}

export function AssessmentSurfacePage({ search = "" }) {
  const policyDomain = parameter(search, "policyDomain");
  const selectedRun = parameter(search, "runId");
  const [rangeDays, setRangeDays] = useState(30);
  const domains = useSurface("/api/v1/domains");
  const scopedPolicyDomain = ownedPolicyDomain(policyDomain, domains);
  const selectedDomainIsOwned = scopedPolicyDomain !== null;
  const runControls = useAssessmentRunControls(scopedPolicyDomain, selectedRun);
  const path =
    scopedPolicyDomain === null
      ? null
      : `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(scopedPolicyDomain)}&rangeDays=${rangeDays}${selectedRun === null ? "" : `&runId=${encodeURIComponent(selectedRun)}`}`;
  const state = useSurface(path);
  if (policyDomain === null) {
    return <DomainSelection surface="Assessments" path="/assessments" state={domains} />;
  }
  if (domains.status !== "ready" || !isDomainList(domains.data?.domains)) {
    return (
      <DomainSelection
        surface="Assessments"
        path="/assessments"
        policyDomain={policyDomain}
        state={domains}
      />
    );
  }
  if (!selectedDomainIsOwned) {
    return (
      <>
        <DomainSelection
          surface="Assessments"
          path="/assessments"
          policyDomain={policyDomain}
          state={domains}
        />
        <SurfaceError detail="The selected policy domain is not available to this authenticated tenant." />
      </>
    );
  }
  if (state.status !== "ready") {
    return (
      <>
        <DomainSelection
          surface="Assessments"
          path="/assessments"
          policyDomain={policyDomain}
          state={domains}
        />
        <SurfaceState state={state} />
      </>
    );
  }
  return (
    <>
      <DomainSelection
        surface="Assessments"
        path="/assessments"
        policyDomain={policyDomain}
        state={domains}
      />
      <AssessmentSurfaceGuidance />
      <AssessmentRunControls
        policyDomain={scopedPolicyDomain}
        selectedRun={selectedRun}
        state={runControls}
      />
      <div data-screen="assessments">
        <AssessmentSurface
          history={state.data.history}
          detail={state.data.detail}
          selectorHealth={state.data.selectorHealth}
          complianceTrend={state.data.complianceTrend}
          onRangeChange={setRangeDays}
        />
      </div>
    </>
  );
}

export const ASSESSMENT_TRIGGER_BOUND =
  "At most one assessment can be queued or running for this domain at a time.";
export const ASSESSMENT_TERMINAL_POLL_ATTEMPTS = 60;
export const ASSESSMENT_TERMINAL_POLL_INTERVAL_MS = 5_000;

const terminalAssessmentOutcomes = new Set(["complete", "partial", "failed"]);

export function ownedPolicyDomain(policyDomain, domainState) {
  if (
    policyDomain === null ||
    domainState.status !== "ready" ||
    !isDomainList(domainState.data?.domains)
  ) {
    return null;
  }
  return domainState.data.domains.some(({ domain }) => domain === policyDomain)
    ? policyDomain
    : null;
}

export function AssessmentRunControls({ policyDomain, selectedRun = null, state }) {
  const selectedRunId = positiveInteger(selectedRun);
  const feedback = state.trigger;
  return (
    <Panel aria-labelledby="assessment-run-controls-heading" aria-busy={String(state.busy)}>
      <div className="panel-heading-row">
        <div>
          <p className="eyebrow">Manual assessment</p>
          <h2 id="assessment-run-controls-heading">Run assessment</h2>
          <p id="assessment-trigger-bound">
            {ASSESSMENT_TRIGGER_BOUND} After starting a run, this page checks for a terminal result
            at most 60 times, five seconds apart; the run remains in history if that wait expires.
          </p>
        </div>
        <Button
          aria-describedby="assessment-trigger-bound"
          disabled={state.busy || state.status !== "ready"}
          onClick={state.onTrigger}
        >
          {state.busy ? "Waiting for assessment" : "Run assessment"}
        </Button>
      </div>
      {feedback === null ? null : (
        <p className="notice" role={feedback.kind === "error" ? "alert" : "status"}>
          {feedback.message}
          {feedback.runId === null ? null : (
            <>
              {" "}
              <a
                href={`/assessments?policyDomain=${encodeURIComponent(policyDomain)}&runId=${String(feedback.runId)}`}
              >
                Open run {String(feedback.runId)}
              </a>
              .
            </>
          )}
        </p>
      )}
      {state.detailError === null ? null : (
        <p className="notice" role="alert">
          {state.detailError}
        </p>
      )}
      {state.loadMoreError == null ? null : (
        <p className="notice" role="alert">
          {state.loadMoreError}
        </p>
      )}
      <section aria-labelledby="assessment-api-history-heading">
        <h3 id="assessment-api-history-heading">Run history</h3>
        {state.status === "loading" ? (
          <LoadingState count={2} label="Loading assessment run history" />
        ) : state.status === "error" ? (
          <ErrorState title="Assessment run history could not be loaded">{state.error}</ErrorState>
        ) : state.runs.length === 0 ? (
          <p>No assessment runs are available for this domain.</p>
        ) : (
          <ol aria-label={`Assessment runs for ${policyDomain}`}>
            {state.runs.map((run) => (
              <li key={run.id}>
                <a
                  aria-current={run.id === selectedRunId ? "page" : undefined}
                  href={`/assessments?policyDomain=${encodeURIComponent(policyDomain)}&runId=${String(run.id)}`}
                >
                  Run {String(run.id)} started {run.startedAt}
                </a>{" "}
                — {assessmentRunStatus(run)}
              </li>
            ))}
          </ol>
        )}
        {state.nextCursor === null ? null : (
          <Button intent="secondary" disabled={state.loadingMore} onClick={state.onLoadMore}>
            {state.loadingMore ? "Loading older runs" : "Load older runs"}
          </Button>
        )}
      </section>
    </Panel>
  );
}

function useAssessmentRunControls(policyDomain, selectedRun) {
  const [state, setState] = useState({
    status: policyDomain === null ? "idle" : "loading",
    runs: [],
    nextCursor: null,
    error: null,
    detailError: null,
    loadMoreError: null,
    loadingMore: false,
    busy: false,
    trigger: null,
  });
  const activeRequest = useRef(0);
  const triggerBusy = useRef(false);
  useEffect(() => {
    activeRequest.current += 1;
    const requestId = activeRequest.current;
    triggerBusy.current = false;
    if (policyDomain === null) {
      setState((current) => ({ ...current, status: "idle", runs: [], nextCursor: null }));
      return undefined;
    }
    const controller = new globalThis.AbortController();
    setState({
      status: "loading",
      runs: [],
      nextCursor: null,
      error: null,
      detailError: null,
      loadMoreError: null,
      loadingMore: false,
      busy: false,
      trigger: null,
    });
    void fetchAssessmentRuns(policyDomain, { signal: controller.signal })
      .then((page) => {
        if (activeRequest.current !== requestId) return;
        setState((current) => ({
          ...current,
          status: "ready",
          runs: page.assessments,
          nextCursor: page.nextCursor,
        }));
      })
      .catch((error) => {
        if (activeRequest.current !== requestId || error?.name === "AbortError") return;
        setState((current) => ({
          ...current,
          status: "error",
          error: error instanceof Error ? error.message : "Assessment history could not be loaded.",
        }));
      });
    return () => {
      controller.abort();
      if (activeRequest.current === requestId) activeRequest.current += 1;
    };
  }, [policyDomain]);

  useEffect(() => {
    const runId = positiveInteger(selectedRun);
    if (policyDomain === null || selectedRun === null) {
      setState((current) => ({ ...current, detailError: null }));
      return undefined;
    }
    if (runId === null) {
      setState((current) => ({
        ...current,
        detailError: "The selected assessment run is invalid.",
      }));
      return undefined;
    }
    const controller = new globalThis.AbortController();
    const requestId = activeRequest.current;
    void fetchAssessmentRun(policyDomain, runId, { signal: controller.signal })
      .then(() => {
        if (activeRequest.current === requestId) {
          setState((current) => ({ ...current, detailError: null }));
        }
      })
      .catch((error) => {
        if (activeRequest.current !== requestId || error?.name === "AbortError") return;
        setState((current) => ({
          ...current,
          detailError:
            error instanceof Error
              ? error.message
              : "The selected assessment run could not be loaded.",
        }));
      });
    return () => controller.abort();
  }, [policyDomain, selectedRun]);

  const onTrigger = useCallback(async () => {
    if (policyDomain === null || triggerBusy.current || state.status !== "ready") return;
    triggerBusy.current = true;
    const requestId = activeRequest.current;
    const baseline = new Map(state.runs.map((run) => [run.id, isTerminalAssessment(run)]));
    setState((current) => ({
      ...current,
      busy: true,
      trigger: { kind: "status", message: "Submitting the assessment request.", runId: null },
    }));
    try {
      const accepted = await triggerAssessmentRun(policyDomain);
      if (activeRequest.current !== requestId) return;
      setState((current) => ({
        ...current,
        trigger: {
          kind: "status",
          message:
            accepted.status === "queued"
              ? "Assessment queued. Waiting for a terminal result."
              : "An assessment is already queued or running. Waiting for its terminal result.",
          runId: null,
        },
      }));
      const terminal = await pollForTerminalAssessment(policyDomain, baseline, {
        isActive: () => activeRequest.current === requestId,
        onPage: (page) => {
          setState((current) => ({
            ...current,
            runs: mergeAssessmentRuns(current.runs, page.assessments),
          }));
        },
      });
      if (activeRequest.current !== requestId) return;
      await recordTerminalAssessment(policyDomain, terminal, {
        fetchDetail: fetchAssessmentRun,
        isActive: () => activeRequest.current === requestId,
        setState,
      });
    } catch (error) {
      if (activeRequest.current !== requestId || error?.name === "AbortError") return;
      setState((current) => ({
        ...current,
        busy: false,
        trigger: {
          kind: "error",
          message: error instanceof Error ? error.message : "The assessment could not be started.",
          runId: null,
        },
      }));
    } finally {
      triggerBusy.current = false;
    }
  }, [policyDomain, state.runs, state.status]);

  const onLoadMore = useCallback(async () => {
    if (
      policyDomain === null ||
      state.status !== "ready" ||
      state.nextCursor === null ||
      state.loadingMore
    ) {
      return;
    }
    const cursor = state.nextCursor;
    const requestId = activeRequest.current;
    setState((current) => ({ ...current, loadingMore: true, loadMoreError: null }));
    try {
      const page = await fetchAssessmentRuns(policyDomain, { cursor });
      if (activeRequest.current !== requestId) return;
      setState((current) => ({
        ...current,
        runs: mergeAssessmentRuns(current.runs, page.assessments),
        nextCursor: page.nextCursor,
        loadingMore: false,
        loadMoreError: null,
      }));
    } catch (error) {
      if (activeRequest.current !== requestId || error?.name === "AbortError") return;
      setState((current) => ({
        ...current,
        loadingMore: false,
        loadMoreError:
          error instanceof Error ? error.message : "Older assessment runs could not be loaded.",
      }));
    }
  }, [policyDomain, state.loadingMore, state.nextCursor, state.status]);

  return { ...state, onTrigger, onLoadMore };
}

export async function recordTerminalAssessment(
  policyDomain,
  terminal,
  { fetchDetail = fetchAssessmentRun, isActive = () => true, setState },
) {
  setState((current) => ({
    ...current,
    busy: false,
    detailError: null,
    trigger: {
      kind: terminal.outcome === "failed" ? "error" : "status",
      message: `Assessment reached terminal state ${terminal.outcome}.`,
      runId: terminal.id,
    },
  }));
  try {
    await fetchDetail(policyDomain, terminal.id);
  } catch (error) {
    if (!isActive() || error?.name === "AbortError") return;
    setState((current) => ({
      ...current,
      detailError:
        error instanceof Error ? error.message : "The assessment run detail could not be loaded.",
    }));
  }
}

export async function triggerAssessmentRun(policyDomain, request = defaultFetch) {
  const response = await request("/api/v1/assessments", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ policyDomain }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const result = body.data;
  if (
    result?.policyDomain !== policyDomain ||
    !new Set(["queued", "already-queued", "running"]).has(result?.status)
  ) {
    throw new Error("The assessment trigger response was invalid.");
  }
  return result;
}

export async function fetchAssessmentRuns(
  policyDomain,
  { cursor = null, request = defaultFetch, signal } = {},
) {
  const parameters = new globalThis.URLSearchParams({ policyDomain, limit: "100" });
  if (cursor !== null) parameters.set("cursor", cursor);
  const response = await request(`/api/v1/assessments?${parameters.toString()}`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const page = body.data;
  if (
    !Array.isArray(page?.assessments) ||
    !(page.nextCursor === null || typeof page.nextCursor === "string") ||
    !page.assessments.every(
      (run) => isAssessmentRunSummary(run) && run.policyDomain === policyDomain,
    )
  ) {
    throw new Error("The assessment history response was invalid.");
  }
  return page;
}

export async function fetchAssessmentRun(
  policyDomain,
  runId,
  { request = defaultFetch, signal } = {},
) {
  const response = await request(`/api/v1/assessments/${String(runId)}`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const run = body.data?.assessment;
  if (
    !isAssessmentRunSummary(run) ||
    run.policyDomain !== policyDomain ||
    !Array.isArray(run.findings)
  ) {
    throw new Error("The assessment detail response was invalid.");
  }
  return run;
}

export async function pollForTerminalAssessment(
  policyDomain,
  baseline,
  {
    request = defaultFetch,
    wait = waitFor,
    maxAttempts = ASSESSMENT_TERMINAL_POLL_ATTEMPTS,
    intervalMs = ASSESSMENT_TERMINAL_POLL_INTERVAL_MS,
    isActive = () => true,
    onPage = () => {},
  } = {},
) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (!isActive()) throw abortError();
    const page = await fetchAssessmentRuns(policyDomain, { request });
    if (!isActive()) throw abortError();
    onPage(page);
    const terminal = page.assessments.find(
      (run) => isTerminalAssessment(run) && baseline.get(run.id) !== true,
    );
    if (terminal !== undefined) return terminal;
    if (attempt + 1 < maxAttempts) await wait(intervalMs);
  }
  throw new Error(
    `The assessment did not reach a terminal state after ${String(maxAttempts)} checks. It remains queued or running and will appear in history when complete.`,
  );
}

function isAssessmentRunSummary(run) {
  return (
    run !== null &&
    typeof run === "object" &&
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    typeof run.policyDomain === "string" &&
    typeof run.startedAt === "string" &&
    (run.finishedAt === null || typeof run.finishedAt === "string") &&
    (run.score === null || typeof run.score === "number") &&
    (run.grade === null || typeof run.grade === "string") &&
    new Set(["complete", "partial", "failed", "unknown"]).has(run.outcome) &&
    (run.errorCode === null || typeof run.errorCode === "string")
  );
}

function isTerminalAssessment(run) {
  return run.finishedAt !== null && terminalAssessmentOutcomes.has(run.outcome);
}

function assessmentRunStatus(run) {
  if (isTerminalAssessment(run)) return `${run.outcome}, finished ${run.finishedAt}`;
  return "not yet terminal";
}

export function mergeAssessmentRuns(first, second) {
  const byId = new Map();
  for (const run of [...first, ...second]) byId.set(run.id, run);
  return [...byId.values()].sort((left, right) => right.id - left.id);
}

function positiveInteger(value) {
  if (value === null || !/^\d+$/u.test(String(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function waitFor(milliseconds) {
  return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds));
}

function abortError() {
  return new globalThis.DOMException("The assessment wait was cancelled.", "AbortError");
}

export function ReportSurfaceGuidance() {
  return (
    <Explanation id="reports-guidance" summary="How to use report evidence">
      <p>
        Reports show what receiving systems observed for the selected domain. Use ingested reports
        to inspect individual evidence, then use alignment and volume to find sending sources that
        need attention. Import report files only when they belong to the selected domain.
      </p>
    </Explanation>
  );
}

export function AssessmentSurfaceGuidance() {
  return (
    <Explanation id="assessments-guidance" summary="How to use an assessment">
      <p>
        An assessment records the domain posture observed at one point in time. Review checks that
        need action, apply the recommended record changes deliberately, then run verification again
        to capture new evidence. A check that could not run is unavailable, not a pass.
      </p>
      <p>
        A pass means the published configuration met that check when observed. Needs action means
        the evidence identifies a change for this domain. Skipped means the check did not apply;
        unavailable means it could not be completed and contributes neither a pass nor a failure.
      </p>
    </Explanation>
  );
}

export function SourceInventoryPage() {
  const state = useSurface("/api/v1/sources");
  const onboardingState = useSurface("/api/v1/sources/onboarding");
  const [selectedAsn, setSelectedAsn] = useState("all");
  const [selectedSourceIp, setSelectedSourceIp] = useState(null);
  const [selectedSourceIps, setSelectedSourceIps] = useState([]);
  const [bulkState, setBulkState] = useState({
    busy: false,
    outcome: null,
    message: null,
  });
  const [onboardingOverrides, setOnboardingOverrides] = useState(null);
  const [onboardingBusy, setOnboardingBusy] = useState(null);
  const bulkBusyRef = useRef(false);
  const onboardingBusyRef = useRef(false);
  const sourceDetailRef = useRef(null);
  const onboardingEntries =
    onboardingOverrides ??
    (onboardingState.status === "ready" ? onboardingState.data.onboarding : []);
  const updateSelection = useCallback((sourceIp, selected) => {
    setSelectedSourceIps((current) =>
      selected
        ? [...new Set([...current, sourceIp])]
        : current.filter((candidate) => candidate !== sourceIp),
    );
  }, []);
  const applyBulkDecision = useCallback(async (sourceIps, decision) => {
    if (bulkBusyRef.current) return;
    bulkBusyRef.current = true;
    setBulkState({ busy: true, outcome: null, message: null });
    try {
      const outcome = await updateSourceDecisions(sourceIps, { decision });
      setSelectedSourceIps([]);
      setBulkState({
        busy: false,
        outcome: outcome.rejected.length === 0 ? "success" : "failure",
        message: `${outcome.applied.length} applied; ${outcome.rejected.length} rejected.`,
      });
    } catch (error) {
      setBulkState({
        busy: false,
        outcome: "failure",
        message:
          error instanceof Error ? error.message : "The source decisions could not be stored.",
      });
    } finally {
      bulkBusyRef.current = false;
    }
  }, []);
  const openSourceInPage = useCallback((event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target?.closest?.('a[href^="/sources/"]');
    const href = anchor?.getAttribute("href");
    if (href === null || href === undefined) return;
    const sourceIp = safeDecode(href.slice("/sources/".length));
    if (sourceIp === null || sourceIp === "") return;
    event.preventDefault();
    setSelectedSourceIp(sourceIp);
  }, []);
  useEffect(() => {
    if (selectedSourceIp !== null) {
      sourceDetailRef.current?.focus();
      sourceDetailRef.current?.scrollIntoView({ block: "start" });
    }
  }, [selectedSourceIp]);
  if (state.status !== "ready") return <SurfaceState state={state} />;
  const resolveOnboarding = async (entry, resolution) => {
    if (onboardingBusyRef.current) return;
    onboardingBusyRef.current = true;
    setOnboardingBusy(entry.sourceIp);
    setBulkState({ busy: false, outcome: null, message: null });
    try {
      await updateSenderOnboarding(entry.sourceIp, resolution);
      setOnboardingOverrides((current) =>
        (current ?? onboardingEntries).map((candidate) =>
          candidate.sourceIp === entry.sourceIp
            ? {
                ...resolveSenderOnboarding(candidate, resolution),
                stateChangedAt: new Date().toISOString(),
              }
            : candidate,
        ),
      );
      setBulkState({
        busy: false,
        outcome: "success",
        message: `Onboarding state updated for ${entry.sourceIp}.`,
      });
    } catch (error) {
      setBulkState({
        busy: false,
        outcome: "failure",
        message:
          error instanceof Error ? error.message : "The onboarding resolution could not be stored.",
      });
    } finally {
      onboardingBusyRef.current = false;
      setOnboardingBusy(null);
    }
  };
  return (
    <div data-screen="sources" onClick={openSourceInPage}>
      <SourceMutationFeedback outcome={bulkState.outcome} message={bulkState.message} />
      <SourceInventoryRegion>
        <SourceInventory
          sources={state.data.sources}
          truncated={state.data.truncated}
          selectedAsn={selectedAsn}
          onAsnChange={setSelectedAsn}
          selectedSourceIps={selectedSourceIps}
          onSelectionChange={updateSelection}
          onBulkDecision={selectedSourceIps.length === 0 ? undefined : applyBulkDecision}
          busy={bulkState.busy}
        />
      </SourceInventoryRegion>
      <SourceClassificationGuidance />
      {onboardingState.status === "ready" ? (
        <SenderOnboardingQueue
          entries={onboardingEntries}
          busy={onboardingBusy !== null}
          onResolve={resolveOnboarding}
        />
      ) : (
        <section aria-labelledby="sender-onboarding-heading">
          <div className="page-section-heading">
            <h2 id="sender-onboarding-heading">Sender onboarding</h2>
          </div>
          <SurfaceState state={onboardingState} />
        </section>
      )}
      {state.data.sources.length === 0 ? null : selectedSourceIp === null ? (
        <Panel className="source-selection-prompt">
          <p className="eyebrow">Source drilldown</p>
          <h2>Select a source above</h2>
          <p>
            Open an observed address to inspect its enrichment, operator decision, and retained
            authentication history.
          </p>
        </Panel>
      ) : (
        <div id="source-drilldown" ref={sourceDetailRef} tabIndex={-1}>
          <SourceDrilldownSurface sourceIp={selectedSourceIp} embedded />
        </div>
      )}
    </div>
  );
}

export function SourceMutationFeedback({ outcome, message }) {
  if (message === null || outcome === null) return null;
  const failed = outcome === "failure";
  return (
    <p
      className={`notice ${failed ? "notice-error" : "notice-success"}`}
      role={failed ? "alert" : "status"}
    >
      {message}
    </p>
  );
}

export function SenderOnboardingQueue({ entries, busy = false, onResolve }) {
  return (
    <section aria-labelledby="sender-onboarding-heading" aria-busy={busy ? "true" : undefined}>
      <div className="page-section-heading">
        <p className="eyebrow">Detected sender workflow</p>
        <h2 id="sender-onboarding-heading">Sender onboarding</h2>
        <p>
          Every detected source remains visible from first observation through an operator
          resolution. Queue age is evidence age, not a risk score.
        </p>
      </div>
      {entries.length === 0 ? (
        <EmptyState title="No senders have been detected yet">
          <p>The queue will appear after aggregate-report evidence arrives.</p>
        </EmptyState>
      ) : (
        <div className="panel-stack">
          {entries.map((entry) => {
            return (
              <Panel as="article" key={entry.sourceIp}>
                <div className="panel-heading-row">
                  <div>
                    <h3>
                      <code>{entry.sourceIp}</code>
                    </h3>
                    <StatusPill tone={onboardingTone(entry.state)}>
                      {onboardingLabel(entry.state)}
                    </StatusPill>
                  </div>
                  <span className="muted">
                    {String(entry.queueAgeDays)} {entry.queueAgeDays === 1 ? "day" : "days"} in
                    queue
                  </span>
                </div>
                <dl className="boundary-list">
                  <div>
                    <dt>Authentication</dt>
                    <dd>
                      DKIM {entry.authentication.dkim} · SPF {entry.authentication.spf}
                    </dd>
                  </div>
                  <div>
                    <dt>Enrichment</dt>
                    <dd>
                      {entry.enrichment.platformName ??
                        entry.enrichment.networkOperator ??
                        entry.enrichment.ptr ??
                        "Unavailable"}
                    </dd>
                  </div>
                  <div>
                    <dt>Evidence</dt>
                    <dd>
                      {entry.policyDomains.length} policy domain
                      {entry.policyDomains.length === 1 ? "" : "s"} ·{" "}
                      {Number(entry.messageCount).toLocaleString("en-GB")} messages
                    </dd>
                  </div>
                  <div>
                    <dt>Last state change</dt>
                    <dd>{formatUtc(entry.stateChangedAt)}</dd>
                  </div>
                </dl>
                <ul>
                  {entry.policyDomains.map((evidence) => (
                    <li key={evidence.domain}>
                      {evidence.domain}: {evidence.authentication},{" "}
                      {Number(evidence.messageCount).toLocaleString("en-GB")} messages across{" "}
                      {String(evidence.periodsObserved)} period
                      {evidence.periodsObserved === 1 ? "" : "s"}
                    </li>
                  ))}
                </ul>
                {onResolve === undefined ? null : (
                  <div className="button-row" aria-label="Onboarding actions">
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void onResolve(entry, {
                          kind: "authorise",
                          spfInclude: null,
                        })
                      }
                    >
                      Authorise
                    </Button>
                    <Button
                      intent="secondary"
                      disabled={busy}
                      onClick={() => void onResolve(entry, { kind: "mark-forwarder" })}
                    >
                      Mark forwarder
                    </Button>
                    <Button
                      intent="secondary"
                      disabled={busy}
                      onClick={() =>
                        void onResolve(entry, {
                          kind: "needs-investigation",
                        })
                      }
                    >
                      Investigate
                    </Button>
                    <Button
                      intent="destructive"
                      disabled={busy}
                      onClick={() => void onResolve(entry, { kind: "reject" })}
                    >
                      Reject
                    </Button>
                  </div>
                )}
              </Panel>
            );
          })}
        </div>
      )}
    </section>
  );
}

function onboardingTone(state) {
  if (state === "resolved") return "success";
  return state === "needs-investigation" ? "warn" : "neutral";
}

function onboardingLabel(state) {
  if (state === "resolved") return "Resolved";
  if (state === "needs-investigation") return "Needs investigation";
  return "Detected";
}

function formatUtc(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? "Unknown"
    : new Intl.DateTimeFormat("en-GB", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      }).format(date);
}

export function SourceDrilldownPage({ pathname }) {
  const encoded = pathname.slice("/sources/".length);
  const sourceIp = encoded === "" ? null : safeDecode(encoded);
  if (sourceIp === null || sourceIp === "") {
    return <SurfaceError detail="The source address is missing." />;
  }
  return <SourceDrilldownSurface sourceIp={sourceIp} />;
}

function SourceDrilldownSurface({ sourceIp, embedded = false }) {
  const path = sourceIp === "" ? null : `/api/v1/sources/${encodeURIComponent(sourceIp)}`;
  const state = useSurface(path);
  const observations = useSourceObservations(sourceIp);
  const [decisionState, setDecisionState] = useState({
    decision: null,
    history: [],
    busy: false,
    error: null,
  });
  useEffect(() => {
    if (state.status !== "ready") return;
    setDecisionState({
      decision: state.data.source.decision,
      history: state.data.source.decisionHistory,
      busy: false,
      error: null,
    });
  }, [sourceIp, state]);
  const applyDecision = useCallback(async (requestedSource, patch) => {
    setDecisionState((current) => ({ ...current, busy: true, error: null }));
    try {
      const result = await updateSourceDecision(requestedSource, patch);
      setDecisionState({
        decision: result.decision,
        history: result.history,
        busy: false,
        error: null,
      });
    } catch (error) {
      setDecisionState((current) => ({
        ...current,
        busy: false,
        error: error instanceof Error ? error.message : "The source decision could not be stored.",
      }));
    }
  }, []);
  if (path === null) return <SurfaceError detail="The source address is missing." />;
  if (state.status !== "ready") return <SurfaceState state={state} />;
  const history =
    observations.status === "ready" ? observations.items : state.data.source.data.history;
  return (
    <div data-screen={embedded ? undefined : "sources"} data-embedded-source={String(embedded)}>
      {embedded ? null : (
        <Button as="a" intent="ghost" href="/sources">
          Back to sources by network
        </Button>
      )}
      {decisionState.error === null ? null : (
        <p className="notice" role="alert">
          {decisionState.error}
        </p>
      )}
      <SourceDrilldown
        data={{ ...state.data.source.data, history }}
        forwarding={state.data.source.forwarding}
        actionsAvailable={!decisionState.busy}
        decision={decisionState.decision}
        decisionHistory={decisionState.history}
        onApprove={(ip) => applyDecision(ip, { decision: "approved" })}
        onMarkThirdParty={(ip) => applyDecision(ip, { decision: "third-party" })}
        onForwardingDecision={(ip, forwardingVerdict) => applyDecision(ip, { forwardingVerdict })}
        onTag={(ip, patch) => applyDecision(ip, patch)}
        onMute={(ip, patch) => applyDecision(ip, patch)}
        historyHasMore={observations.status === "ready" && observations.nextCursor !== null}
        historyLoading={observations.loadingMore === true}
        historyError={observations.pageError}
        onLoadMoreHistory={observations.loadMore}
      />
    </div>
  );
}

function useSourceObservations(sourceIp) {
  const activeSource = useRef(sourceIp);
  const [state, setState] = useState({
    status: sourceIp === null ? "idle" : "loading",
    items: [],
    nextCursor: null,
    loadingMore: false,
    pageError: null,
  });
  useEffect(() => {
    activeSource.current = sourceIp;
    if (sourceIp === null) return undefined;
    const controller = new globalThis.AbortController();
    let ignore = false;
    setState({
      status: "loading",
      items: [],
      nextCursor: null,
      loadingMore: false,
      pageError: null,
    });
    void fetchObservationPage(sourceIp, null, controller.signal)
      .then((page) => {
        if (!ignore) {
          setState({
            status: "ready",
            items: page.observations,
            nextCursor: page.nextCursor,
            loadingMore: false,
            pageError: null,
          });
        }
      })
      .catch((error) => {
        if (ignore || error?.name === "AbortError") return;
        setState({
          status: "error",
          items: [],
          nextCursor: null,
          loadingMore: false,
          pageError: null,
        });
      });
    return () => {
      ignore = true;
      controller.abort();
    };
  }, [sourceIp]);

  const loadMore = useCallback(() => {
    if (
      sourceIp === null ||
      state.status !== "ready" ||
      state.nextCursor === null ||
      state.loadingMore
    ) {
      return;
    }
    const cursor = state.nextCursor;
    const requestedSource = sourceIp;
    setState((current) => ({
      ...current,
      loadingMore: true,
      pageError: null,
    }));
    void fetchObservationPage(requestedSource, cursor)
      .then((page) => {
        if (activeSource.current !== requestedSource) return;
        setState((current) => ({
          status: "ready",
          items: appendUniqueObservations(current.items, page.observations),
          nextCursor: page.nextCursor,
          loadingMore: false,
          pageError: null,
        }));
      })
      .catch((error) => {
        if (activeSource.current !== requestedSource) return;
        setState((current) => ({
          ...current,
          loadingMore: false,
          pageError:
            error instanceof Error ? error.message : "Older observations could not be loaded.",
        }));
      });
  }, [sourceIp, state]);

  return { ...state, loadMore };
}

async function fetchObservationPage(sourceIp, cursor, signal) {
  const parameters = new globalThis.URLSearchParams({ limit: "50" });
  if (cursor !== null) parameters.set("cursor", cursor);
  const response = await defaultFetch(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/observations?${parameters.toString()}`,
    signal === undefined ? undefined : { signal },
  );
  const body = await response.json();
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return body.data;
}

export function appendUniqueObservations(current, next) {
  const seen = new Set(current.map((item) => item.rowId));
  return [...current, ...next.filter((item) => !seen.has(item.rowId))];
}

export function TlsSurfacePage({ search = "" }) {
  const policyDomain = parameter(search, "policyDomain");
  const [rangeDays, setRangeDays] = useState(30);
  const path =
    policyDomain === null
      ? null
      : `/api/v1/tls?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=${rangeDays}`;
  const state = useSurface(path);
  const domains = useSurface("/api/v1/domains");
  if (policyDomain === null) {
    return <DomainSelection surface="TLS reporting" path="/tls" state={domains} />;
  }
  if (state.status !== "ready") return <SurfaceState state={state} />;
  return (
    <div
      aria-label="TLS delivery reporting meanings"
      data-feature="tls-surface"
      data-point-of-use-explanation="tls-delivery-reporting"
      data-screen="tls"
      role="region"
    >
      <Explanation id="tls-reporting-explanation" summary="What TLS delivery reporting means">
        <p>
          This evidence shows whether other mail systems could establish the encrypted delivery your
          domain advertises. A failure identifies a delivery path to investigate; it does not mean
          the message content was exposed or that every recipient was affected.
        </p>
      </Explanation>
      <label className="tls-range-control">
        Reporting range{" "}
        <select value={rangeDays} onChange={(event) => setRangeDays(Number(event.target.value))}>
          <option value="7">7 days</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
        </select>
      </label>
      <TlsRptAnalyticsView analytics={state.data.analytics} />
    </div>
  );
}

function useSurface(path) {
  const [state, setState] = useState({
    status: path === null ? "idle" : "loading",
  });
  useEffect(() => {
    if (path === null) {
      setState({ status: "idle" });
      return undefined;
    }
    const controller = new globalThis.AbortController();
    let ignore = false;
    setState({ status: "loading" });
    void defaultFetch(path, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || body?.status !== "ok") {
          throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
        }
        if (!ignore) setState({ status: "ready", data: body.data });
      })
      .catch((error) => {
        if (ignore || error?.name === "AbortError") return;
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "The surface could not be loaded.",
        });
      });
    return () => {
      ignore = true;
      controller.abort();
    };
  }, [path]);
  return state;
}

function SurfaceState({ state }) {
  return state.status === "error" ? (
    <SurfaceError detail={state.detail} />
  ) : (
    <LoadingState count={4} label="Loading tenant-scoped product data" />
  );
}

function SurfaceError({ detail }) {
  return <ErrorState title="This view could not be loaded">{detail}</ErrorState>;
}

export function DomainSelection({ surface, path, policyDomain = null, state }) {
  if (state.status === "error") return <SurfaceError detail={state.detail} />;
  if (state.status !== "ready") {
    return <LoadingState count={1} label="Loading monitored domains" />;
  }
  if (!isDomainList(state.data?.domains)) {
    return <SurfaceError detail="The monitored domains response was invalid." />;
  }
  if (state.data.domains.length === 0) {
    return (
      <EmptyState
        title="No monitored domains yet"
        action={
          <Button as="a" href="/domains/new">
            Add a domain
          </Button>
        }
      >
        <p>Add a monitored domain before viewing {surface.toLowerCase()}.</p>
      </EmptyState>
    );
  }
  return (
    <DomainPicker
      surface={surface}
      path={path}
      policyDomain={policyDomain}
      domains={state.data.domains}
    />
  );
}

export function DomainPicker({ surface, path, policyDomain = null, domains }) {
  return (
    <Panel aria-label={`Choose a policy domain for ${surface}`}>
      <div className="panel-heading-row">
        <div>
          <p className="eyebrow">Policy domain</p>
          <h2>Choose a monitored domain</h2>
          <p>Only domains available to your authenticated tenant are listed here.</p>
        </div>
      </div>
      <ul>
        {domains.map(({ domain }) => (
          <li key={domain}>
            <Button
              as="a"
              aria-current={domain === policyDomain ? "page" : undefined}
              href={policyDomainHref(path, domain)}
              intent={domain === policyDomain ? "primary" : "secondary"}
            >
              {domain}
            </Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function policyDomainHref(path, domain) {
  return `${path}?policyDomain=${encodeURIComponent(domain)}`;
}

function isDomainList(value) {
  return (
    Array.isArray(value) &&
    value.every(
      (domain) =>
        domain !== null &&
        typeof domain === "object" &&
        typeof domain.domain === "string" &&
        domain.domain.trim() !== "",
    )
  );
}

function parameter(search, name) {
  const values = new globalThis.URLSearchParams(search).getAll(name);
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

function reportFilters(search, policyDomain) {
  const parameters = new globalThis.URLSearchParams(search);
  const reporter = singleOptional(parameters, "reporter");
  const reportType = singleOptional(parameters, "reportType");
  const periodStart = dateEpoch(singleOptional(parameters, "periodStart"));
  const periodEndValue = singleOptional(parameters, "periodEnd");
  const periodEnd = periodEndValue === null ? undefined : dateEpoch(periodEndValue, 86_399);
  return {
    policyDomain,
    ...(reporter === null ? {} : { reporter }),
    ...(reportType === null ? {} : { reportType }),
    ...(periodStart === undefined ? {} : { periodStart }),
    ...(periodEnd === undefined ? {} : { periodEnd }),
  };
}

function reportSurfacePath(filters) {
  const parameters = new globalThis.URLSearchParams({
    policyDomain: filters.policyDomain,
  });
  for (const key of ["reporter", "reportType", "periodStart", "periodEnd"]) {
    const value = filters[key];
    if (value !== undefined && value !== null) {
      parameters.set(key, String(value));
    }
  }
  return `/api/v1/report-surface?${parameters.toString()}`;
}

function reportCollectionPath(policyDomain) {
  const parameters = new globalThis.URLSearchParams({ policyDomain, limit: "100" });
  return `/api/v1/reports?${parameters.toString()}`;
}

function singleOptional(parameters, name) {
  const values = parameters.getAll(name);
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

function dateEpoch(value, offsetSeconds = 0) {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined;
  const milliseconds = globalThis.Date.parse(`${value}T00:00:00.000Z`);
  return globalThis.Number.isFinite(milliseconds)
    ? Math.floor(milliseconds / 1_000) + offsetSeconds
    : undefined;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}
