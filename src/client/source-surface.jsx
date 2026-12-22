import {
  ForwardedMailExplanation,
  sourceEntityForIp,
  microLabelClass,
  findingRegionClass,
  findingHeadingClass,
  findingSubheadingClass,
} from "./forwarded-mail.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import { Button, StatusWord } from "@m7kni/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import SourceDrilldown from "../features/sources/source-drilldown.jsx";
import { NamedSourceInventory } from "../features/sources/source-inventory.jsx";
import { platformRemediationForEntity } from "../reference-data/platform-remediation.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";
import {
  SourceInventoryRegion,
  updateSourceDecision,
  updateSourceEntityDecision,
} from "./sources.jsx";
import { SurfaceError, SurfaceState, safeDecode, useSurface } from "./surface-shared.jsx";

export function SourceInventoryPage() {
  const state = useSurface("/api/v1/source-entities");
  const [override, setOverride] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [feedback, setFeedback] = useState({ outcome: null, message: null });
  if (state.status !== "ready") return <SurfaceState state={state} />;
  const entities = override ?? state.data.entities;
  const applyDecision = async (entityKey, decision) => {
    if (busyKey !== null) return;
    setBusyKey(entityKey);
    try {
      await updateSourceEntityDecision(entityKey, decision);
      setOverride(
        entities.map((entity) => (entity.key === entityKey ? { ...entity, decision } : entity)),
      );
      setFeedback({ outcome: "success", message: "Source decision stored." });
    } catch (error) {
      setFeedback({
        outcome: "failure",
        message:
          error instanceof Error ? error.message : "The source decision could not be stored.",
      });
    } finally {
      setBusyKey(null);
    }
  };
  return (
    <div
      className="grid min-w-0 gap-6 text-ink"
      data-screen="sources"
      data-source-model="named-entities"
    >
      <SourceMutationFeedback outcome={feedback.outcome} message={feedback.message} />
      <SourceInventoryRegion>
        <NamedSourceInventory entities={entities} busyKey={busyKey} onDecision={applyDecision} />
      </SourceInventoryRegion>
    </div>
  );
}

export function SourceMutationFeedback({ outcome, message }) {
  if (message === null || outcome === null) return null;
  const failed = outcome === "failure";
  return (
    <p
      className={`border-l-2 bg-surface px-6 py-4 text-sm text-ink-soft ${
        failed ? "border-fail" : "border-ok"
      }`}
      role={failed ? "alert" : "status"}
    >
      {message}
    </p>
  );
}

export function SenderOnboardingQueue({ entries, busy = false, onResolve }) {
  return (
    <section
      aria-labelledby="sender-onboarding-heading"
      aria-busy={busy ? "true" : undefined}
      className="grid min-w-0 gap-4"
    >
      <header className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Detected sender workflow
        </p>
        <h2 className="text-md font-semibold text-ink" id="sender-onboarding-heading">
          Sender onboarding
        </h2>
        <p className="text-sm text-ink-soft">
          Every detected source remains visible from first observation through an operator
          resolution. Queue age is evidence age, not a risk score.
        </p>
      </header>
      {entries.length === 0 ? (
        <div className={calloutClass()} role="status">
          <h3 className="text-sm font-semibold text-ink">No senders have been detected yet</h3>
          <p className="mt-1 text-sm text-ink-soft">
            The queue will appear after aggregate-report evidence arrives.
          </p>
        </div>
      ) : (
        <div className="grid divide-y divide-border border-y border-border">
          {entries.map((entry) => {
            return (
              <article className="grid gap-4 bg-surface px-6 py-4" key={entry.sourceIp}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="font-mono text-sm font-semibold text-ink">
                      <code>{entry.sourceIp}</code>
                    </h3>
                    <StatusWord
                      className="mt-1"
                      note={onboardingLabel(entry.state)}
                      status={onboardingStatus(entry.state)}
                    />
                  </div>
                  <span className="font-mono text-xs text-ink-muted">
                    {String(entry.queueAgeDays)} {entry.queueAgeDays === 1 ? "day" : "days"} in
                    queue
                  </span>
                </div>
                <dl className="grid divide-y divide-border border-y border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                  <div className="px-3 py-2 first:pl-0">
                    <dt className="text-xs text-ink-muted">Authentication</dt>
                    <dd className="mt-1 text-sm text-ink">
                      DKIM {entry.authentication.dkim} - SPF {entry.authentication.spf}
                    </dd>
                  </div>
                  <div className="px-3 py-2">
                    <dt className="text-xs text-ink-muted">Enrichment</dt>
                    <dd className="mt-1 text-sm text-ink">
                      {entry.enrichment.platformName ??
                        entry.enrichment.networkOperator ??
                        entry.enrichment.ptr ??
                        "Unavailable"}
                    </dd>
                  </div>
                  <div className="px-3 py-2">
                    <dt className="text-xs text-ink-muted">Evidence</dt>
                    <dd className="mt-1 text-sm text-ink">
                      {entry.policyDomains.length} policy domain
                      {entry.policyDomains.length === 1 ? "" : "s"} -{" "}
                      {Number(entry.messageCount).toLocaleString("en-GB")} messages
                    </dd>
                  </div>
                  <div className="px-3 py-2 last:pr-0">
                    <dt className="text-xs text-ink-muted">Last state change</dt>
                    <dd className="mt-1 font-mono text-xs text-ink">
                      {formatUtc(entry.stateChangedAt)}
                    </dd>
                  </div>
                </dl>
                <ul className="grid gap-1 text-sm text-ink-soft">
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
                  <div
                    className="flex flex-wrap gap-2"
                    role="group"
                    aria-label="Onboarding actions"
                  >
                    <Button
                      disabled={busy}
                      size="sm"
                      onClick={() =>
                        void onResolve(entry, {
                          kind: "authorized",
                          spfInclude: null,
                        })
                      }
                    >
                      Mark authorized
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() => void onResolve(entry, { kind: "forwarder" })}
                      size="sm"
                      variant="outline"
                    >
                      Mark forwarder
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void onResolve(entry, {
                          kind: "needs-investigation",
                        })
                      }
                      size="sm"
                      variant="outline"
                    >
                      Mark needs investigation
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() => void onResolve(entry, { kind: "unauthorized" })}
                      size="sm"
                      variant="destructive"
                    >
                      Mark unauthorized
                    </Button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function onboardingStatus(state) {
  if (state === "resolved") return "ok";
  return "warn";
}

function onboardingLabel(state) {
  if (state === "resolved") return "Resolved";
  if (state === "needs-investigation") return "Needs investigation";
  return "Detected";
}

function formatUtc(value) {
  return formatOperatorTimestamp(value);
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
  const sourceEntities = useSurface(path === null ? null : "/api/v1/source-entities");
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
  const sourceEntity =
    sourceEntities.status === "ready"
      ? sourceEntityForIp(sourceEntities.data.entities, sourceIp)
      : null;
  return (
    <div
      className="grid min-w-0 gap-6 text-ink"
      data-screen={embedded ? undefined : "sources"}
      data-embedded-source={String(embedded)}
    >
      {embedded ? null : (
        <a
          className="w-fit text-sm font-medium text-ink underline decoration-strong underline-offset-2 focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          href="/sources"
        >
          Back to sending sources
        </a>
      )}
      {decisionState.error === null ? null : (
        <p
          className={calloutClass({ tone: "fail", className: "text-sm text-ink-soft" })}
          role="alert"
        >
          {decisionState.error}
        </p>
      )}
      <SourceDrilldown
        data={{ ...state.data.source.data, history }}
        forwarding={state.data.source.forwarding}
        evidence={
          <>
            <ForwardedMailExplanation
              forwarding={state.data.source.forwarding}
              entity={sourceEntity}
              entityEvidenceAvailable={sourceEntities.status === "ready"}
            />
            <PlatformRemediationPanel
              entity={sourceEntity}
              entityEvidenceAvailable={sourceEntities.status === "ready"}
              hasRetainedFailure={hasRetainedDmarcFailure(history)}
            />
          </>
        }
        actionsAvailable
        busy={decisionState.busy}
        decision={decisionState.decision}
        decisionHistory={decisionState.history}
        onAuthorize={(ip) => applyDecision(ip, { decision: "authorized" })}
        onMarkForwarder={(ip) => applyDecision(ip, { decision: "forwarder" })}
        onForwardingDecision={(ip, forwardingVerdict) => applyDecision(ip, { forwardingVerdict })}
        onTag={(ip, patch) => applyDecision(ip, patch)}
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
          pageError:
            error instanceof Error ? error.message : "Source observations could not be loaded.",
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

export function hasRetainedDmarcFailure(history) {
  return history.some(
    (point) =>
      String(point.dkimEvaluated).toLowerCase() === "fail" &&
      String(point.spfEvaluated).toLowerCase() === "fail",
  );
}

export function PlatformRemediationPanel({
  entity,
  entityEvidenceAvailable = true,
  hasRetainedFailure = false,
}) {
  const entityShowsFailure =
    typeof entity?.compliancePercent === "number" && entity.compliancePercent < 100;
  if (!hasRetainedFailure && !entityShowsFailure) return null;
  const resolution = platformRemediationForEntity(entity, entityEvidenceAvailable);
  if (resolution.kind !== "known") {
    return (
      <section
        id="platform-remediation"
        aria-labelledby="platform-remediation-heading"
        className={findingRegionClass}
        data-v2-finding="platform-remediation"
        data-platform-remediation-key={resolution.kind}
      >
        <p className={microLabelClass}>Source remediation</p>
        <h2 className={findingHeadingClass} id="platform-remediation-heading">
          Identify the sender before changing DNS
        </h2>
        <p className="mt-1 text-sm text-ink-soft">{resolution.reason}</p>
        <ol className="mt-3 grid gap-2 pl-5 text-sm text-ink-soft">
          <li>
            Confirm the sending service from an expected message or an operator-owned account.
          </li>
          <li>Use that service's current domain-authentication instructions.</li>
          <li>Do not add an SPF include based on PTR or network ownership alone.</li>
          <li>Verify the change with a new message and new aggregate-report evidence.</li>
        </ol>
      </section>
    );
  }
  return (
    <section
      id="platform-remediation"
      aria-labelledby="platform-remediation-heading"
      className={findingRegionClass}
      data-v2-finding="platform-remediation"
      data-platform-remediation-key={resolution.platformKey}
    >
      <p className={microLabelClass}>Source remediation</p>
      <h2 className={findingHeadingClass} id="platform-remediation-heading">
        Authenticate {resolution.name}
      </h2>
      <h3 className={findingSubheadingClass}>SPF authorization</h3>
      <p className="mt-1 text-sm text-ink-soft">{resolution.spf.summary}</p>
      <ol className="mt-3 grid gap-2 pl-5 text-sm text-ink-soft">
        {resolution.spf.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <h3 className={findingSubheadingClass}>DKIM signing</h3>
      <p className="mt-1 text-sm text-ink-soft">{resolution.dkim.summary}</p>
      <ol className="mt-3 grid gap-2 pl-5 text-sm text-ink-soft">
        {resolution.dkim.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <h3 className={findingSubheadingClass}>What alignment this can achieve</h3>
      <p className="mt-1 text-sm text-ink-soft">{resolution.alignment}</p>
      <details className="mt-4 text-sm text-ink-soft">
        <summary className="cursor-pointer font-medium text-ink focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
          Official sources, verified 25 Aug 2026
        </summary>
        <ul className="mt-2 grid gap-1 pl-5">
          {resolution.sources.map((source) => (
            <li key={source.url}>
              <a
                className="text-ink underline decoration-strong underline-offset-2"
                href={source.url}
              >
                {source.title}
              </a>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
