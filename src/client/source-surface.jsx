import { useCallback, useEffect, useRef, useState } from "react";

import SourceDrilldown from "../features/sources/source-drilldown.jsx";
import { NamedSourceInventory } from "../features/sources/source-inventory.jsx";
import { platformRemediationForEntity } from "../reference-data/platform-remediation.ts";
import { Button, EmptyState, Panel, StatusPill } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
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
    <div data-screen="sources" data-source-model="named-entities">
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

export function sourceEntityForIp(entities, sourceIp) {
  return (
    entities.find((entity) => entity.addresses.some((address) => address.ip === sourceIp)) ?? null
  );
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
      <Panel
        id="platform-remediation"
        aria-labelledby="platform-remediation-heading"
        data-platform-remediation-key={resolution.kind}
      >
        <p className="eyebrow">Source remediation</p>
        <h2 id="platform-remediation-heading">Identify the sender before changing DNS</h2>
        <p>{resolution.reason}</p>
        <ol>
          <li>
            Confirm the sending service from an expected message or an operator-owned account.
          </li>
          <li>Use that service's current domain-authentication instructions.</li>
          <li>Do not add an SPF include based on PTR or network ownership alone.</li>
          <li>Verify the change with a new message and new aggregate-report evidence.</li>
        </ol>
      </Panel>
    );
  }
  return (
    <Panel
      id="platform-remediation"
      aria-labelledby="platform-remediation-heading"
      data-platform-remediation-key={resolution.platformKey}
    >
      <p className="eyebrow">Source remediation</p>
      <h2 id="platform-remediation-heading">Authenticate {resolution.name}</h2>
      <h3>SPF authorization</h3>
      <p>{resolution.spf.summary}</p>
      <ol>
        {resolution.spf.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <h3>DKIM signing</h3>
      <p>{resolution.dkim.summary}</p>
      <ol>
        {resolution.dkim.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <h3>What alignment this can achieve</h3>
      <p>{resolution.alignment}</p>
      <details>
        <summary>Official sources, verified 25 Aug 2026</summary>
        <ul>
          {resolution.sources.map((source) => (
            <li key={source.url}>
              <a className="inline-link" href={source.url}>
                {source.title}
              </a>
            </li>
          ))}
        </ul>
      </details>
    </Panel>
  );
}

export function forwardedMailPresentation(forwarding, entity, entityEvidenceAvailable = true) {
  const forwardedMessages = nonnegativeCount(forwarding?.likelyForwardedMessages);
  const unauthorisedMessages = nonnegativeCount(forwarding?.likelyUnauthorisedMessages);
  const availableEntity = entityEvidenceAvailable ? (entity ?? null) : null;
  const entityDecision = availableEntity?.decision ?? "uncategorized";
  const entityMarksForwarder =
    entityDecision === "forwarder" || availableEntity?.proposedDecision === "forwarder";
  const entityMarksUnauthorised =
    entityDecision === "unauthorized" || entityDecision === "suspicious";
  const forwardedPattern = forwarding?.label === "likely-forwarded";
  const bothFailedPattern = forwarding?.label === "likely-unauthorised";
  const evidence = [...(forwarding?.signals ?? [])];

  if (forwardedMessages > 0) {
    evidence.unshift(
      `${formatCount(forwardedMessages)} messages passed aligned DKIM while aligned SPF failed.`,
    );
  }
  if (unauthorisedMessages > 0) {
    evidence.unshift(
      `For ${formatCount(unauthorisedMessages)} messages, both aligned DKIM and aligned SPF failed.`,
    );
  }
  if (!entityEvidenceAvailable) {
    evidence.push(
      "Source-entity evidence is unavailable, so this explanation uses authentication evidence only.",
    );
  } else if (availableEntity === null) {
    evidence.push("No matching source-entity attribution or operator decision is recorded.");
  } else {
    evidence.push(entityEvidence(availableEntity));
  }

  if (entityMarksUnauthorised && bothFailedPattern) {
    return {
      kind: "spoofing-evidence",
      heading: "Treat this as spoofing evidence, not benign forwarding",
      summary:
        "Both aligned SPF and aligned DKIM failed, so no surviving aligned identity explains the traffic as benign forwarding.",
      evidence,
      action:
        "Investigate whether this source was expected and preserve a representative message if available. Do not whitelist it as a forwarder. Aggregate reports support this treatment but do not prove sender intent.",
    };
  }

  if (entityMarksForwarder && bothFailedPattern) {
    return {
      kind: "signature-breaking-intermediary",
      heading: "A forwarding intermediary may be breaking DKIM",
      summary:
        "SPF commonly fails after forwarding, but DKIM also failed here. A forwarder that rewrites signed headers or the signed body can break the signature that would otherwise preserve DMARC alignment.",
      evidence,
      action:
        "Confirm that this intermediary is expected, then configure it to preserve the original signature or apply a new aligned DKIM signature. Do not add it to the original sender's SPF merely to hide the forwarded SPF failure.",
    };
  }

  if (forwardedPattern) {
    return {
      kind: "benign-forwarding",
      heading: "Benign forwarding is likely",
      summary:
        "SPF checks the forwarding server against the original envelope sender, so that server is usually not authorised by the original sender's SPF record. DMARC alignment survived because an aligned DKIM signature still passed after the forwarding hop.",
      evidence,
      action:
        "If this is an expected intermediary, no SPF change is needed. Monitor whether aligned DKIM continues to survive. Do not add the forwarder to the original sender's SPF solely to make forwarded mail pass SPF.",
    };
  }

  return {
    kind: "unresolved",
    heading: "The failure pattern is not classified yet",
    summary:
      "SPF failure can be caused by forwarding, while simultaneous SPF and DKIM failure can also be caused by signature rewriting, misconfiguration, or spoofing. The retained evidence does not distinguish them safely.",
    evidence,
    action:
      "Do not classify this as forwarding or spoofing yet. Check whether the source is expected and look for a repeated DKIM-pass/SPF-fail pattern or a corroborating operator decision.",
  };
}

export function ForwardedMailExplanation({
  forwarding,
  entity,
  entityEvidenceAvailable = true,
  idPrefix = "forwarded-mail",
}) {
  const presentation = forwardedMailPresentation(forwarding, entity, entityEvidenceAvailable);
  const headingId = `${idPrefix}-heading`;
  return (
    <Panel
      aria-labelledby={headingId}
      data-forwarded-mail-explanation=""
      data-forwarded-mail-kind={presentation.kind}
    >
      <p className="eyebrow">Forwarded-mail triage</p>
      <h2 id={headingId}>{presentation.heading}</h2>
      <h3>Why SPF fails after forwarding</h3>
      <p>{presentation.summary}</p>
      <h3>Evidence behind this classification</h3>
      <ul>
        {presentation.evidence.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <h3>What to do</h3>
      <p>{presentation.action}</p>
      <ForwardedMailDecisionGuide />
    </Panel>
  );
}

function ForwardedMailDecisionGuide() {
  return (
    <details>
      <summary>How the three cases differ</summary>
      <dl className="boundary-list" aria-label="Forwarded mail decision guide">
        <div>
          <dt>Benign forwarding</dt>
          <dd>Aligned SPF fails at the new sending server, while aligned DKIM still passes.</dd>
        </div>
        <div>
          <dt>Signature-breaking intermediary</dt>
          <dd>
            The source is known or proposed as a forwarder, but both aligned SPF and aligned DKIM
            fail after the intermediary handled the message.
          </dd>
        </div>
        <div>
          <dt>Spoofing evidence</dt>
          <dd>
            Both mechanisms fail and an operator decision identifies the source entity as
            unauthorised or suspicious. Aggregate evidence still does not prove intent.
          </dd>
        </div>
      </dl>
    </details>
  );
}

function entityEvidence(entity) {
  const strength = entity.weak ? "weak attribution" : `${entity.attribution} attribution`;
  if (entity.decision === "unauthorized" || entity.decision === "suspicious") {
    return `Source-entity evidence: the operator classified this source entity as ${entity.decision}; ${strength}.`;
  }
  if (entity.decision === "forwarder") {
    return `Source-entity evidence: the operator classified this source entity as a forwarder; ${strength}.`;
  }
  if (entity.proposedDecision === "forwarder") {
    return `Source-entity evidence proposes a forwarder classification; ${strength}.`;
  }
  return `Source-entity evidence is ${entity.decision}; ${strength}.`;
}

function nonnegativeCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function formatCount(value) {
  return Number(value).toLocaleString("en-GB");
}
