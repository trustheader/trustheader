import { useCallback, useEffect, useRef, useState } from "react";

import AssessmentSurface from "../features/assessments/assessment-surface.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  Explanation,
  LoadingState,
  Panel,
} from "./design-system.jsx";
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
        <SurfaceState state={state} />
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
    <section
      aria-label={`${surface} domain scope`}
      className="domain-scope-selector"
      data-domain-scope="compact"
    >
      <form action={path} method="get">
        <label>
          Domain scope{" "}
          <select defaultValue={selectedDomain ?? ""} name="policyDomain" required>
            <option disabled value="">
              Select a monitored domain
            </option>
            {state.data.domains.map(({ domain }) => (
              <option key={domain} value={domain}>
                {domain}
              </option>
            ))}
          </select>
        </label>{" "}
        <Button type="submit">Apply scope</Button>
      </form>
      <p>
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
      {state.status === "loading" ? (
        <LoadingState count={1} label="Preparing assessment controls" />
      ) : state.status === "error" ? (
        <ErrorState title="Assessment controls could not be prepared">{state.error}</ErrorState>
      ) : null}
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
