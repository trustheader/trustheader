import { useCallback, useEffect, useRef, useState } from "react";

import { resolveSenderOnboarding } from "../features/sources/onboarding";
import SourceDrilldown from "../features/sources/source-drilldown.jsx";
import SourceInventory from "../features/sources/source-inventory.jsx";
import { Button, EmptyState, Panel, StatusPill } from "./design-system.jsx";
import {
  SourceClassificationGuidance,
  SourceInventoryRegion,
  updateSenderOnboarding,
  updateSourceDecision,
  updateSourceDecisions,
} from "./sources.jsx";
import { safeDecode, SurfaceError, SurfaceState, useSurface } from "./surface-shared.jsx";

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
