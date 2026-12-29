import { Tabs, TabsContent, TabsList, TabsTrigger } from "@m7kni/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BulkDecisionDialog, bulkDecisionFeedback } from "../features/sources/bulk-decision.jsx";

import SourceDrilldown from "../features/sources/source-drilldown.jsx";
import { NamedSourceInventory } from "../features/sources/source-inventory.jsx";
import { platformRemediationForEntity } from "../reference-data/platform-remediation.ts";
import { sourceDecisionLabel } from "../shared/operator-copy.ts";
import {
  ForwardedMailExplanation,
  findingHeadingClass,
  findingRegionClass,
  findingSubheadingClass,
  microLabelClass,
  sourceEntityForIp,
} from "./forwarded-mail.jsx";
import { decodeRouteSegment, navigate, resolveAppRoute } from "./routes.js";
import { SenderOnboardingQueue } from "./sender-onboarding.jsx";
import { calloutClass } from "./shell-primitives.jsx";
import {
  decideInBulk,
  fetchSenderOnboarding,
  fetchSourceEntities,
  SourceInventoryRegion,
  updateSenderOnboarding,
  updateSourceDecision,
  updateSourceEntityDecision,
} from "./sources.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import {
  parameter,
  requestData,
  SurfaceError,
  SurfaceState,
  usePagedLoad,
  useSurface,
} from "./surface-shared.jsx";
import { utcDate } from "./utc-date.ts";

export function SourceInventoryPage({ search = "" }) {
  const announce = useStatusAnnouncement();
  const inventory = useSurface("/api/v1/source-entities");
  const onboarding = useSurface("/api/v1/sources/onboarding");
  const view = parameter(search, "view") === "onboarding" ? "onboarding" : "inventory";
  // What the server or a stored change said after the first load.
  const [latestEntities, setLatestEntities] = useState(null);
  const [latestQueue, setLatestQueue] = useState(null);
  const [selection, setSelection] = useState({ sources: [], addresses: [] });
  const [pendingDecision, setPendingDecision] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [feedback, setFeedback] = useState({ outcome: null, message: null, focus: false });
  const feedbackRef = useRef(null);
  const queueRead = useRef(0);
  useEffect(() => {
    if (feedback.focus) feedbackRef.current?.focus();
  }, [feedback]);
  if (inventory.status === "loading") return <SurfaceState state={inventory} />;

  function reportFeedback(next) {
    setFeedback(next);
    if (next.outcome === "success" && next.message) announce(next.message);
  }

  const entities = latestEntities ?? inventory.data?.entities ?? [];
  const queue = latestQueue ?? (onboarding.status === "ready" ? onboarding.data.onboarding : null);
  const waitingCount = queue?.filter((entry) => entry.state !== "resolved").length ?? 0;
  const sourceNames = new Map(
    entities.flatMap((entity) => entity.addresses.map((address) => [address.ip, entity.name])),
  );
  const addressDecisions = new Map((queue ?? []).map((entry) => [entry.sourceIp, entry.decision]));
  // Only what the list still shows can be changed, so the count is never larger than the names.
  const selectedEntities = entities.filter((entity) => selection.sources.includes(entity.key));
  const selectedAddresses = [...sourceNames]
    .filter(([ip]) => selection.addresses.includes(ip))
    .map(([ip, sourceName]) => ({ ip, sourceName, decision: addressDecisions.get(ip) }));

  async function refreshQueue() {
    queueRead.current += 1;
    const read = queueRead.current;
    try {
      const entries = await fetchSenderOnboarding();
      if (read === queueRead.current) setLatestQueue(entries);
    } catch {
      // The old queue is now out of date, so load it again and show any error in its place.
      if (read === queueRead.current) {
        setLatestQueue(null);
        onboarding.retry();
      }
    }
  }

  async function applyDecision(entityKey, decision) {
    if (busyKey !== null) return;
    setBusyKey(entityKey);
    try {
      await updateSourceEntityDecision(entityKey, decision);
      setLatestEntities(
        entities.map((entity) => (entity.key === entityKey ? { ...entity, decision } : entity)),
      );
      reportFeedback({ outcome: "success", message: "Source decision stored.", focus: false });
      void refreshQueue();
    } catch (error) {
      reportFeedback({
        outcome: "failure",
        message:
          error instanceof Error ? error.message : "The source decision could not be stored.",
        focus: false,
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function applyBulkDecision() {
    if (busyKey !== null) return;
    setBusyKey("bulk");
    const outcome = await decideInBulk(
      {
        sources: selectedEntities.map((entity) => entity.key),
        addresses: selectedAddresses.map((address) => address.ip),
      },
      pendingDecision,
    );
    const stored = new Set(
      outcome.applied.filter((item) => item.kind === "source").map((item) => item.id),
    );
    const { outcome: result, message } = bulkDecisionFeedback(outcome, pendingDecision, (item) =>
      item.kind === "source"
        ? (selectedEntities.find((entity) => entity.key === item.id)?.name ?? item.id)
        : item.id,
    );
    let note = "";
    const [read] = await Promise.all([fetchSourceEntities().catch(() => null), refreshQueue()]);
    if (read === null) {
      note = " The list could not be refreshed. Reload the page to see every decision.";
      setLatestEntities(
        entities.map((entity) =>
          stored.has(entity.key) ? { ...entity, decision: pendingDecision } : entity,
        ),
      );
    } else {
      setLatestEntities(read.entities);
    }
    // A failed item can be gone from the list, for example because it was removed meanwhile.
    const listed = read?.entities ?? entities;
    const listedKeys = new Set(listed.map((entity) => entity.key));
    const listedIps = new Set(
      listed.flatMap((entity) => entity.addresses.map((address) => address.ip)),
    );
    const left = [...outcome.rejected, ...outcome.unconfirmed];
    const remaining = left.filter((item) =>
      (item.kind === "source" ? listedKeys : listedIps).has(item.id),
    );
    setSelection({
      sources: remaining.filter((item) => item.kind === "source").map((item) => item.id),
      addresses: remaining.filter((item) => item.kind === "address").map((item) => item.id),
    });
    if (remaining.length > 0) note = ` What did not change is still selected.${note}`;
    if (remaining.length < left.length) {
      note = ` ${left.length - remaining.length} of these ${
        left.length - remaining.length === 1 ? "is" : "are"
      } no longer in the list.${note}`;
    }
    setPendingDecision(null);
    setBusyKey(null);
    reportFeedback({ outcome: result, message: `${message}${note}`, focus: true });
  }

  async function resolveSender(entry, resolution) {
    if (busyKey !== null) return;
    setBusyKey("onboarding");
    try {
      await updateSenderOnboarding(entry.sourceIp, resolution);
      await refreshQueue();
      const result =
        resolution.kind === "needs-investigation"
          ? "marked as needing investigation. It stays in the queue"
          : `marked as ${sourceDecisionLabel(resolution.kind)}`;
      reportFeedback({ outcome: "success", message: `${entry.sourceIp} ${result}.`, focus: true });
    } catch (error) {
      reportFeedback({
        outcome: "failure",
        message: `${entry.sourceIp}: ${
          error instanceof Error ? error.message : "The decision could not be stored."
        }`,
        focus: true,
      });
    } finally {
      setBusyKey(null);
    }
  }

  function showView(next) {
    navigate(next === "onboarding" ? "/sources?view=onboarding" : "/sources", { replace: true });
  }

  return (
    <div
      className="grid min-w-0 gap-6 text-ink"
      data-screen="sources"
      data-source-model="named-entities"
    >
      <SourceMutationFeedback
        focusRef={feedbackRef}
        message={feedback.message}
        outcome={feedback.outcome}
      />
      <Tabs className="min-w-0 flex-col gap-6" onValueChange={showView} value={view}>
        <TabsList
          aria-label="Source views"
          className="w-full justify-start border-b border-border"
          variant="line"
        >
          <TabsTrigger id="source-inventory-tab" value="inventory">
            Sources
          </TabsTrigger>
          <TabsTrigger id="sender-onboarding-tab" value="onboarding">
            {queue === null ? "Sender onboarding" : `Sender onboarding (${waitingCount} waiting)`}
          </TabsTrigger>
        </TabsList>
        <TabsContent
          aria-labelledby="source-inventory-tab"
          className="grid min-w-0 gap-6"
          value="inventory"
        >
          {inventory.status === "ready" ? (
            <SourceInventoryRegion>
              <NamedSourceInventory
                addressDecisions={addressDecisions}
                busyKey={busyKey}
                entities={entities}
                onBulkDecision={setPendingDecision}
                onDecision={applyDecision}
                onSelectionChange={setSelection}
                selected={{
                  sources: selectedEntities.map((entity) => entity.key),
                  addresses: selectedAddresses.map((address) => address.ip),
                }}
                truncated={inventory.data.truncated === true}
              />
            </SourceInventoryRegion>
          ) : (
            <SurfaceState state={inventory} />
          )}
        </TabsContent>
        <TabsContent
          aria-labelledby="sender-onboarding-tab"
          className="grid min-w-0 gap-6"
          value="onboarding"
        >
          {queue === null ? (
            <SurfaceState state={onboarding} />
          ) : (
            <SenderOnboardingQueue
              busy={busyKey !== null}
              entries={queue}
              onResolve={resolveSender}
              sourceNames={sourceNames}
            />
          )}
        </TabsContent>
      </Tabs>
      {pendingDecision === null ? null : (
        <BulkDecisionDialog
          busy={busyKey !== null}
          decision={pendingDecision}
          onCancel={() => setPendingDecision(null)}
          onConfirm={applyBulkDecision}
          selected={{ sources: selectedEntities, addresses: selectedAddresses }}
        />
      )}
    </div>
  );
}

export function SourceMutationFeedback({ outcome, message, focusRef = undefined }) {
  if (message === null || outcome === null) return null;
  const failed = outcome === "failure";
  return (
    <p
      className={`border-l-2 bg-surface px-6 py-4 text-sm text-ink-soft ${
        failed ? "border-fail" : "border-ok"
      }`}
      ref={focusRef}
      tabIndex={-1}
      role={failed ? "alert" : undefined}
    >
      {message}
    </p>
  );
}

function sourceReturnHref(search) {
  const value = parameter(search, "returnTo");
  if (value === null || !/^\/(?:reports|sources)(?:[/?#]|$)/u.test(value)) return "/sources";
  const base = "https://console.invalid";
  try {
    const url = new URL(value, base);
    const route = resolveAppRoute(url.pathname);
    if (url.origin === base && (route === "/reports" || route === "/sources")) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
  } catch {
    // An invalid bookmark falls back to the sending sources list.
  }
  return "/sources";
}

export function SourceDrilldownPage({ pathname, search = "" }) {
  const sourceIp = decodeRouteSegment(pathname.split("/")[2]);
  const returnHref = sourceReturnHref(search);
  const returnLabel = returnHref.startsWith("/reports")
    ? "Back to reports"
    : "Back to sending sources";
  return (
    <div className="grid min-w-0 gap-6 text-ink" data-screen="sources">
      <a
        className="w-fit text-sm font-medium text-ink underline decoration-strong underline-offset-2 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        href={returnHref}
      >
        {returnLabel}
      </a>
      {sourceIp === null ? (
        <SurfaceError detail="The source address is missing." />
      ) : (
        <SourceDrilldownSurface sourceIp={sourceIp} />
      )}
    </div>
  );
}

function SourceDrilldownSurface({ sourceIp }) {
  const path = sourceIp === "" ? null : `/api/v1/sources/${encodeURIComponent(sourceIp)}`;
  const state = useSurface(path);
  const sourceEntities = useSurface(path === null ? null : "/api/v1/source-entities");
  const observations = usePagedLoad(
    useMemo(
      () =>
        path === null ? null : (cursor, signal) => fetchObservationPage(sourceIp, cursor, signal),
      [path, sourceIp],
    ),
    appendUniqueObservations,
  );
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
    observations.status === "ready" ? observations.data.items : state.data.source.data.history;
  const sourceEntity =
    sourceEntities.status === "ready"
      ? sourceEntityForIp(sourceEntities.data.entities, sourceIp)
      : null;
  return (
    <div className="grid min-w-0 gap-6 text-ink" data-embedded-source="false">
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
        historyHasMore={observations.status === "ready" && observations.data.nextCursor !== null}
        historyLoading={observations.loadingMore}
        historyError={
          observations.status === "error" ? observations.detail : observations.loadMoreError
        }
        onLoadMoreHistory={observations.loadMore}
      />
    </div>
  );
}

async function fetchObservationPage(sourceIp, cursor, signal) {
  const parameters = new globalThis.URLSearchParams({ limit: "50" });
  if (cursor !== null) parameters.set("cursor", cursor);
  const { observations, nextCursor } = await requestData(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/observations?${parameters.toString()}`,
    { signal },
  );
  return { items: observations, nextCursor };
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
  const [firstSource] = resolution.sources;
  const verifiedAt =
    firstSource &&
    resolution.sources.every((source) => source.verifiedAt === firstSource.verifiedAt)
      ? firstSource.verifiedAt
      : null;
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
        <summary className="cursor-pointer font-medium text-ink focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2">
          Official sources{verifiedAt === null ? "" : `, verified ${utcDate(verifiedAt)}`}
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
