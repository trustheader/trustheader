import { Button } from "@m7kni/ui";
import { CircleNotchIcon, StethoscopeIcon, WarningIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";

import AssessmentSurface from "../features/assessments/assessment-surface.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import { calloutClass } from "./shell-primitives.jsx";
import {
  isDomainList,
  parameter,
  SurfaceError,
  SurfaceState,
  useSurface,
} from "./surface-shared.jsx";

export function AssessmentSurfacePage({ search = "", onDomainScope = undefined }) {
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
  if (domains.status !== "ready" || !isDomainList(domains.data?.domains)) {
    return (
      <DomainScopeSelector
        onDomainScope={onDomainScope}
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
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="Assessments"
          path="/assessments"
          policyDomain={policyDomain}
          state={domains}
        />
        {policyDomain === null ? null : (
          <SurfaceError detail="The selected policy domain is not available to this authenticated tenant." />
        )}
      </>
    );
  }
  if (state.status !== "ready") {
    return (
      <>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="Assessments"
          path="/assessments"
          policyDomain={policyDomain}
          state={domains}
        />
        <SurfaceState state={state} onRetry={state.retry} />
      </>
    );
  }
  return (
    <>
      <DomainScopeSelector
        onDomainScope={onDomainScope}
        surface="Assessments"
        path="/assessments"
        policyDomain={policyDomain}
        state={domains}
      />
      <div className="grid min-w-0 gap-6" data-screen="assessments">
        <AssessmentSurfaceGuidance />
        <AssessmentSurface
          history={state.data.history}
          detail={state.data.detail}
          selectorHealth={state.data.selectorHealth}
          complianceTrend={state.data.complianceTrend}
          onRangeChange={setRangeDays}
          runControls={
            <AssessmentRunControls policyDomain={scopedPolicyDomain} state={runControls} />
          }
        />
      </div>
    </>
  );
}

export function DomainScopeSelector({
  surface,
  path,
  policyDomain = null,
  state,
  onDomainScope = undefined,
}) {
  const validDomains = state.status === "ready" && isDomainList(state.data?.domains);
  const selectedDomain = validDomains ? ownedPolicyDomain(policyDomain, state) : null;
  useEffect(() => {
    if (selectedDomain !== null) onDomainScope?.(selectedDomain);
  }, [onDomainScope, selectedDomain]);

  if (state.status === "error") {
    return <SurfaceError detail={state.detail} onRetry={state.retry} />;
  }
  if (state.status !== "ready") {
    return (
      <p className="flex items-center gap-2 font-mono text-xs text-ink-muted" role="status">
        <CircleNotchIcon aria-hidden="true" className="size-3.5 animate-spin" />
        Loading monitored domains…
      </p>
    );
  }
  if (!isDomainList(state.data?.domains)) {
    return (
      <SurfaceError detail="The monitored domains response was invalid." onRetry={state.retry} />
    );
  }
  if (state.data.domains.length === 0) {
    return (
      <section className={calloutClass()} role="status">
        <h2 className="text-sm font-semibold text-ink">No monitored domains yet</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Add a monitored domain before viewing {surface.toLowerCase()}.
        </p>
        <div className="mt-3">
          <Button nativeButton={false} render={<a href="/domains/new" />} size="sm">
            Add a domain
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section
      aria-label={`${surface} domain scope`}
      className="domain-scope-selector flex flex-wrap items-end gap-3 border-y border-border bg-surface px-6 py-2"
      data-domain-scope="compact"
    >
      <form action={path} className="flex flex-wrap items-end gap-2 max-md:min-w-0" method="get">
        <label
          className="grid gap-1 font-mono text-2xs font-medium tracking-label text-ink-muted uppercase"
          htmlFor={`${path.slice(1)}-policy-domain`}
        >
          Domain scope
        </label>
        <select
          name="policyDomain"
          className="h-7 min-w-56 rounded-md border border-border bg-canvas px-2 font-mono text-xs text-ink focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring"
          defaultValue={selectedDomain ?? ""}
          id={`${path.slice(1)}-policy-domain`}
          required
        >
          <option disabled value="">
            Select a monitored domain
          </option>
          {state.data.domains.map(({ domain }) => (
            <option key={domain} value={domain}>
              {domain}
            </option>
          ))}
        </select>
        <Button size="sm" type="submit">
          Apply scope
        </Button>
      </form>
      <p className="min-w-0 text-xs text-ink-muted sm:ml-auto">
        {selectedDomain === null
          ? `Choose a domain to view ${surface} evidence.`
          : `Viewing ${selectedDomain}. This scope carries across Reports, Assessments and TLS delivery.`}
      </p>
    </section>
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

export function AssessmentRunControls({ policyDomain, state }) {
  const feedback = state.trigger;
  const retryHistory = state.onRetryHistory ?? state.onRetry;
  const retryDetail = state.onRetryDetail;
  return (
    <section
      aria-busy={String(state.busy)}
      aria-labelledby="assessment-run-controls-heading"
      className="grid justify-items-end gap-2"
      data-v2-assessment-action=""
    >
      <h2 className="sr-only" id="assessment-run-controls-heading">
        Run assessment
      </h2>
      <p className="sr-only" id="assessment-trigger-bound">
        {ASSESSMENT_TRIGGER_BOUND} After starting a run, this page checks for a terminal result at
        most 60 times, five seconds apart; the run remains in history if that wait expires.
      </p>
      <Button
        aria-describedby="assessment-trigger-bound"
        disabled={state.busy || state.status !== "ready"}
        onClick={state.onTrigger}
        size="sm"
      >
        {state.busy ? (
          <CircleNotchIcon aria-hidden="true" className="animate-spin" />
        ) : (
          <StethoscopeIcon aria-hidden="true" />
        )}
        {state.busy ? "Waiting for assessment" : "Run assessment"}
      </Button>
      <div aria-live="polite" className="max-w-xl text-right text-xs text-ink-muted">
        {feedback === null ? null : (
          <p
            className={feedback.kind === "error" ? "text-fail" : "text-ink-muted"}
            role={feedback.kind === "error" ? "alert" : "status"}
          >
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
        {state.detailStatus === "loading" ? (
          <p className="font-mono" role="status">
            Loading the selected assessment run…
          </p>
        ) : null}
        {state.detailError == null ? null : (
          <AssessmentControlError
            title="Selected assessment run could not be loaded"
            action={
              typeof retryDetail === "function" ? (
                <Button
                  aria-label="Retry loading selected assessment run"
                  onClick={retryDetail}
                  size="sm"
                  variant="outline"
                >
                  Try again
                </Button>
              ) : null
            }
          >
            {state.detailError}
          </AssessmentControlError>
        )}
        {state.loadMoreError == null ? null : (
          <p className="text-fail" role="alert">
            {state.loadMoreError}
          </p>
        )}
        {state.status === "loading" ? (
          <p className="font-mono" role="status">
            Preparing assessment controls…
          </p>
        ) : state.status === "error" ? (
          <AssessmentControlError
            title="Assessment controls could not be prepared"
            action={
              typeof retryHistory === "function" ? (
                <Button
                  aria-label="Retry loading assessment history"
                  onClick={retryHistory}
                  size="sm"
                  variant="outline"
                >
                  Try again
                </Button>
              ) : null
            }
          >
            {state.error}
          </AssessmentControlError>
        ) : null}
      </div>
    </section>
  );
}

function AssessmentControlError({ title, action = null, children }) {
  return (
    <div className="flex items-start justify-end gap-2 text-left" role="alert">
      <WarningIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-fail" />
      <div>
        <p className="font-medium text-ink">{title}</p>
        <p className="mt-1 text-ink-muted">{children}</p>
        {action === null ? null : <div className="mt-2">{action}</div>}
      </div>
    </div>
  );
}

function useAssessmentRunControls(policyDomain, selectedRun) {
  const [state, setState] = useState({
    status: policyDomain === null ? "idle" : "loading",
    runs: [],
    nextCursor: null,
    error: null,
    detail: null,
    detailStatus: policyDomain === null || selectedRun === null ? "idle" : "loading",
    detailError: null,
    loadMoreError: null,
    loadingMore: false,
    busy: false,
    trigger: null,
  });
  const activeRequest = useRef(0);
  const historyRequest = useRef(0);
  const historyController = useRef(null);
  const detailRequest = useRef(0);
  const detailController = useRef(null);
  const triggerBusy = useRef(false);

  const loadHistory = useCallback((domain, preserve = false) => {
    historyController.current?.abort();
    const requestId = historyRequest.current + 1;
    historyRequest.current = requestId;
    const controller = new globalThis.AbortController();
    historyController.current = controller;
    setState((current) => ({
      ...current,
      status: "loading",
      runs: preserve ? current.runs : [],
      nextCursor: preserve ? current.nextCursor : null,
      error: null,
      loadMoreError: null,
      loadingMore: false,
      ...(preserve
        ? {}
        : {
            busy: false,
            trigger: null,
          }),
    }));
    void fetchAssessmentRuns(domain, { signal: controller.signal })
      .then((page) => {
        if (historyRequest.current !== requestId) return;
        setState((current) => ({
          ...current,
          status: "ready",
          runs: page.assessments,
          nextCursor: page.nextCursor,
          error: null,
        }));
      })
      .catch((error) => {
        if (historyRequest.current !== requestId || error?.name === "AbortError") return;
        setState((current) => ({
          ...current,
          status: "error",
          error: error instanceof Error ? error.message : "Assessment history could not be loaded.",
        }));
      });
  }, []);

  useEffect(() => {
    activeRequest.current += 1;
    triggerBusy.current = false;
    historyController.current?.abort();
    detailController.current?.abort();
    if (policyDomain === null) {
      setState((current) => ({
        ...current,
        status: "idle",
        runs: [],
        nextCursor: null,
        error: null,
        detail: null,
        detailStatus: "idle",
        detailError: null,
        loadMoreError: null,
        loadingMore: false,
        busy: false,
        trigger: null,
      }));
      return () => {
        historyRequest.current += 1;
        detailRequest.current += 1;
      };
    }
    loadHistory(policyDomain);
    return () => {
      historyRequest.current += 1;
      detailRequest.current += 1;
      historyController.current?.abort();
      detailController.current?.abort();
      activeRequest.current += 1;
    };
  }, [loadHistory, policyDomain]);

  const [detailRetryToken, setDetailRetryToken] = useState(0);
  useEffect(() => {
    detailController.current?.abort();
    const requestId = detailRequest.current + 1;
    detailRequest.current = requestId;
    const runId = positiveInteger(selectedRun);
    if (policyDomain === null || selectedRun === null) {
      setState((current) => ({
        ...current,
        detail: null,
        detailStatus: "idle",
        detailError: null,
      }));
      return undefined;
    }
    if (runId === null) {
      setState((current) => ({
        ...current,
        detail: null,
        detailStatus: "error",
        detailError: "The selected assessment run is invalid.",
      }));
      return undefined;
    }
    const controller = new globalThis.AbortController();
    detailController.current = controller;
    setState((current) => ({
      ...current,
      detail: null,
      detailStatus: "loading",
      detailError: null,
    }));
    void fetchAssessmentRun(policyDomain, runId, { signal: controller.signal })
      .then((detail) => {
        if (detailRequest.current !== requestId) return;
        setState((current) => ({
          ...current,
          detail,
          detailStatus: "ready",
          detailError: null,
        }));
      })
      .catch((error) => {
        if (detailRequest.current !== requestId || error?.name === "AbortError") return;
        setState((current) => ({
          ...current,
          detailStatus: "error",
          detailError:
            error instanceof Error
              ? error.message
              : "The selected assessment run could not be loaded.",
        }));
      });
    return () => {
      controller.abort();
      if (detailRequest.current === requestId) detailRequest.current += 1;
    };
  }, [detailRetryToken, policyDomain, selectedRun]);

  const onRetryHistory = useCallback(() => {
    if (policyDomain === null || state.status === "loading" || state.busy) return;
    loadHistory(policyDomain, true);
  }, [loadHistory, policyDomain, state.busy, state.status]);

  const onRetryDetail = useCallback(() => {
    if (
      policyDomain === null ||
      positiveInteger(selectedRun) === null ||
      state.detailStatus === "loading"
    ) {
      return;
    }
    setDetailRetryToken((current) => current + 1);
  }, [policyDomain, selectedRun, state.detailStatus]);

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
      if (activeRequest.current === requestId) triggerBusy.current = false;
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

  return {
    ...state,
    onTrigger,
    onLoadMore,
    onRetry: onRetryHistory,
    onRetryHistory,
    onRetryDetail,
  };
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

export function AssessmentSurfaceGuidance() {
  return (
    <details className="bg-surface px-6 py-3 text-sm text-ink-soft" id="assessments-guidance">
      <summary
        aria-controls="assessments-guidance-content"
        className="cursor-pointer font-medium text-ink"
      >
        How to use an assessment
      </summary>
      <div className="grid gap-3 pt-3" id="assessments-guidance-content">
        <p>
          An assessment records the domain posture observed at one point in time. Review checks that
          need action, apply the recommended record changes deliberately, then run verification
          again to capture new evidence. A check that could not run is unavailable, not a pass.
        </p>
        <p>
          A pass means the published configuration met that check when observed. Needs action means
          the evidence identifies a change for this domain. Skipped means the check did not apply;
          unavailable means it could not be completed and contributes neither a pass nor a failure.
        </p>
      </div>
    </details>
  );
}
