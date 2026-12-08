import { StatusWord, Button as UiButton } from "@m7kni/ui";
import { useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { rolloutRecordCopy } from "../shared/operator-copy.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

function Button({ intent = "primary", as = undefined, href = undefined, children, ...props }) {
  const variant = intent === "primary" ? "default" : intent;
  if (as === "a")
    return (
      <UiButton
        nativeButton={false}
        render={<a href={href} {...props} />}
        size="sm"
        variant={variant}
      >
        {children}
      </UiButton>
    );
  return (
    <UiButton size="sm" variant={variant} {...props}>
      {children}
    </UiButton>
  );
}
function Surface({ as: Tag = "section", className = "", children, ...props }) {
  return (
    <Tag className={`border border-border bg-surface p-5 ${className}`.trim()} {...props}>
      {children}
    </Tag>
  );
}
function EmptySurface({ title, action = null, children }) {
  return (
    <section className={calloutClass()} role="status">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <div className="mt-1 text-sm text-ink-soft">{children}</div>
      {action === null ? null : <div className="mt-3">{action}</div>}
    </section>
  );
}
function StatusLabel({ tone = "neutral", children }) {
  if (tone === "neutral" || tone === "info") {
    return (
      <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em] text-ink-muted">
        <span aria-hidden="true">○ </span>
        <span>{children}</span>
      </span>
    );
  }
  const status =
    tone === "success" || tone === "ok"
      ? "ok"
      : tone === "ember" || tone === "critical"
        ? "fail"
        : "warn";
  return <StatusWord note={children} status={status} />;
}
function Guidance({ id, summary, children }) {
  return (
    <details className="border-y border-border bg-surface px-6 py-3" id={id}>
      <summary
        aria-controls={`${id}-content`}
        className="cursor-pointer text-sm font-medium text-ink"
      >
        {summary}
      </summary>
      <div className="mt-3 grid gap-2 text-sm text-ink-soft" id={`${id}-content`}>
        {children}
      </div>
    </details>
  );
}

const policies = new Set(["none", "quarantine", "reject"]);
const stageKinds = new Set([
  "monitoring",
  "unpublished",
  "legacy-sampling",
  "testing",
  "quarantine",
  "reject",
  "unavailable",
]);
const stageMechanisms = new Set(["none", "legacy-pct", "current-t"]);
const recommendations = new Set(["advance", "hold", "complete", "unavailable"]);
const readinessStates = new Set(["ready", "not-ready", "cannot-evaluate", "maintain-and-verify"]);
const blockerSeverities = new Set(["warn", "critical"]);
const blockerKinds = new Set([
  "empty-inventory",
  "observation-window",
  "unidentified-sender",
  "unauthenticated-sender",
  "low-frequency-sender",
  "source-entity-decision",
  "source-entity-authentication",
  "source-entity-low-frequency",
  "inventory-incomplete",
  "report-evidence-unavailable",
  "unevaluated-report-data",
  "invalid-policy",
  "stalled-stage",
]);
const sourceDecisions = new Set(["unreviewed", "approved", "third-party", "unauthorized"]);
const remediationProgress = new Set([
  "needs-review",
  "in-progress",
  "resolved",
  "dismissed-illegitimate",
]);
const remediationAvailability = new Set(["exact", "guidance-only", "unavailable"]);

export async function loadRollout(request = defaultFetch, signal = undefined) {
  const response = await request("/api/v1/rollout", {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  const assessments = body?.data?.assessments;
  if (
    !response.ok ||
    body?.status !== "ok" ||
    !Array.isArray(assessments) ||
    !assessments.every(isRolloutAssessment)
  ) {
    throw new Error(
      body?.error?.message ??
        (response.ok
          ? "The rollout response was invalid."
          : `The request failed with ${response.status}.`),
    );
  }
  return assessments;
}

export default function RolloutPage() {
  const [state, setState] = useState({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [selectedDomain, setSelectedDomain] = useState(readRolloutDomain);
  const heading = useRef(null);
  const restoreFocus = useRef(false);

  useEffect(() => {
    const controller = new globalThis.AbortController();
    void loadRollout(defaultFetch, controller.signal).then(
      (assessments) => {
        if (!controller.signal.aborted) setState({ status: "ready", assessments });
      },
      (error) => {
        if (controller.signal.aborted) return;
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "Rollout guidance could not be loaded.",
        });
      },
    );
    return () => controller.abort();
  }, [attempt]);
  useEffect(() => {
    function onPopState() {
      const domain = readRolloutDomain();
      if (domain !== selectedDomain) {
        restoreFocus.current = true;
        setSelectedDomain(domain);
      }
    }
    globalThis.addEventListener("popstate", onPopState);
    return () => globalThis.removeEventListener("popstate", onPopState);
  }, [selectedDomain]);
  useEffect(() => {
    if (restoreFocus.current && heading.current !== null) {
      heading.current.focus({ preventScroll: true });
      heading.current.closest('[data-screen="rollout"]')?.scrollIntoView({ block: "start" });
      restoreFocus.current = false;
    }
  }, [selectedDomain, state.status]);

  function navigate(event) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    globalThis.history.pushState(null, "", event.currentTarget.href);
    restoreFocus.current = true;
    setSelectedDomain(readRolloutDomain());
  }

  if (state.status === "loading") {
    return (
      <div data-screen="rollout">
        <RouteLoadingState count={4} label="Loading rollout guidance" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div data-screen="rollout">
        <ErrorState
          title="Rollout guidance could not load"
          action={
            <Button
              onClick={() => {
                setState({ status: "loading" });
                setAttempt((current) => current + 1);
              }}
            >
              Try again
            </Button>
          }
        >
          <p>{state.detail}</p>
        </ErrorState>
      </div>
    );
  }
  return (
    <RolloutView
      assessments={state.assessments}
      selectedDomain={selectedDomain}
      onNavigate={navigate}
      heading={heading}
    />
  );
}

function readRolloutDomain() {
  return new globalThis.URLSearchParams(globalThis.location?.search).get("domain");
}

export function RolloutView({ assessments, selectedDomain = null, onNavigate, heading }) {
  const assessment =
    selectedDomain === null
      ? undefined
      : assessments.find(({ policyDomain }) => policyDomain === selectedDomain);
  return (
    <div className="grid min-w-0 gap-4 text-ink" data-screen="rollout" data-v2-findings="rollout">
      {selectedDomain !== null ? (
        <>
          <a className="inline-link w-fit" href="/rollout" onClick={onNavigate}>
            <span aria-hidden="true">← </span>All rollout domains
          </a>
          {assessment === undefined ? (
            <>
              <h1 ref={heading} tabIndex={-1}>
                Rollout assessment unavailable
              </h1>
              <EmptySurface title="No assessment for this domain">
                <p>Choose a domain from the rollout list to see its stored evidence.</p>
              </EmptySurface>
            </>
          ) : (
            <RolloutAssessmentSection assessment={assessment} heading={heading} />
          )}
        </>
      ) : (
        <>
          <PageHeading heading={heading} />
          <RolloutGuidance />
          {assessments.length === 0 ? (
            <EmptySurface
              title="No monitored domains are ready for rollout analysis"
              action={
                <Button as="a" href="/domains">
                  Review monitored domains
                </Button>
              }
            >
              <p>Add and verify a domain before TrustHeader can assess a policy change.</p>
            </EmptySurface>
          ) : (
            <RolloutSummary assessments={assessments} onNavigate={onNavigate} />
          )}
        </>
      )}
    </div>
  );
}

const summaryRow =
  "min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-3 sm:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1fr)_5rem]";

function RolloutSummary({ assessments, onNavigate }) {
  return (
    <div
      className="min-w-0 border border-border bg-surface"
      role="group"
      aria-label="Domain rollout summaries"
      data-rollout-summary=""
    >
      <div aria-hidden="true" className={`${summaryRow} hidden text-xs text-ink-muted sm:grid`}>
        <span>Domain</span>
        <span>Current stage</span>
        <span>Next step</span>
        <span>Blockers</span>
      </div>
      <ul className="m-0 list-none p-0">
        {assessments.map((assessment) => {
          const count = groupBlockers(assessment).size;
          const status = recommendationStatus(assessment, count);
          return (
            <li
              className={`${summaryRow} grid border-t border-border max-sm:first:border-t-0`}
              key={assessment.policyDomain}
            >
              <div className="col-span-full min-w-0 sm:col-span-1">
                <h2 className="text-sm font-semibold">
                  <a
                    className="inline-link font-mono [overflow-wrap:anywhere]"
                    href={`/rollout?domain=${encodeURIComponent(assessment.policyDomain)}`}
                    onClick={onNavigate}
                  >
                    {assessment.policyDomain}
                    <span aria-hidden="true"> →</span>
                  </a>
                </h2>
                <StatusLabel tone={status.tone}>{status.label}</StatusLabel>
              </div>
              <p className="col-span-full text-sm sm:col-span-1">
                <span className="text-xs text-ink-muted sm:sr-only">Current stage: </span>
                {assessment.currentStage.label}
              </p>
              <p className="text-sm">
                <span className="text-xs text-ink-muted sm:sr-only">Next step: </span>
                {nextStepLabel(assessment)}
              </p>
              <p className="text-right text-sm sm:text-left">
                <span className="text-xs text-ink-muted sm:sr-only">Blockers: </span>
                <span className="font-mono tabular-nums">{count.toLocaleString("en-GB")}</span>
              </p>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function canPublishNextRecord({ nextStep, nextAction, recommendation }) {
  return (
    nextAction !== null &&
    !nextAction.blocked &&
    (nextStep?.kind === "publish-monitoring" || recommendation === "advance")
  );
}

function nextStepLabel(assessment) {
  const { currentStage, nextStep } = assessment;
  if (nextStep === null) {
    return currentStage.kind === "reject" ? "Maintain and verify" : "Review current policy";
  }
  if (!canPublishNextRecord(assessment)) {
    return `Review before p=${nextStep.targetPolicy}`;
  }
  if (nextStep.kind === "publish-monitoring") return "Publish monitoring policy";
  if (nextStep.kind === "exit-testing") return `End testing for p=${nextStep.targetPolicy}`;
  if (nextStep.kind === "replace-legacy-sampling") return "Replace legacy sampling";
  return `Publish p=${nextStep.targetPolicy}`;
}

export function RolloutGuidance() {
  return (
    <Guidance id="rollout-guidance" summary="How to use rollout guidance">
      <p>
        Rollout means moving a domain from monitoring towards quarantine or rejection. An
        observation window is the period of received reports used to estimate which legitimate
        messages a stricter policy would affect; missing report evidence is not counted as safe.
      </p>
      <p>
        This view recommends a next step but does not publish or change the domain policy. Reviewing
        a source decision changes how that sender is classified for future assessments; it does not
        alter the sender or the domain’s DNS records.
      </p>
    </Guidance>
  );
}

function PageHeading({ heading }) {
  return (
    <header className="grid min-w-0 gap-1 border-b border-border pb-5">
      <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        Guided policy rollout
      </p>
      <h1 ref={heading} tabIndex={-1}>
        Rollout &amp; enforcement
      </h1>
      <p>Review the evidence before you move to a stricter DMARC policy.</p>
    </header>
  );
}

function RolloutAssessmentSection({ assessment, heading }) {
  const groups = groupBlockers(assessment);
  const count = groups.size;
  const status = recommendationStatus(assessment, count);
  const stage = assessment.currentStage;
  return (
    <div className="grid min-w-0 gap-4" data-rollout-detail="">
      <header className="grid min-w-0 gap-1 border-b border-border pb-3">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Enforcement readiness assessment
        </p>
        <h1 className="font-mono [overflow-wrap:anywhere]" ref={heading} tabIndex={-1}>
          {assessment.policyDomain}
        </h1>
        <StatusLabel tone={status.tone}>
          {status.label}
          {count === 0 ? "" : ` · ${String(count)} ${count === 1 ? "blocker" : "blockers"}`}
        </StatusLabel>
        <p className="text-sm text-ink-soft">{assessment.recommendationDetail}</p>
      </header>

      <NextRecord assessment={assessment} />
      <BlockerReviews assessment={assessment} groups={groups} />

      <Surface>
        <h2>Current stage</h2>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt>Stage</dt>
            <dd>{stage.label}</dd>
          </div>
          <div>
            <dt>Time at stage</dt>
            <dd>
              {stage.daysInStage === null
                ? "Unknown"
                : `${String(stage.daysInStage)} days of stored stage evidence`}
              {stage.isStalled ? " · Stalled" : ""}
            </dd>
          </div>
          <div>
            <dt>Transition mechanism</dt>
            <dd>{mechanismLabel(stage)}</dd>
          </div>
          <div>
            <dt>Next policy</dt>
            <dd>{assessment.nextStep?.targetPolicy ?? "No stricter step"}</dd>
          </div>
        </dl>
        <p>{mechanismGuidance(stage)}</p>
      </Surface>

      <div className="grid min-w-0 gap-1 border-b border-border pb-3">
        <h2>Observation window</h2>
        <p>
          {String(assessment.observationWindow.observedDays)} of{" "}
          {String(assessment.observationWindow.minimumDays)} minimum days observed
        </p>
      </div>
      <Surface>
        <StatusLabel tone={assessment.observationWindow.adequate ? "success" : "warn"}>
          {assessment.observationWindow.adequate ? "Window adequate" : "Window incomplete"}
        </StatusLabel>
        <p>{assessment.observationWindow.detail}</p>
      </Surface>

      <div className="grid min-w-0 gap-1 border-b border-border pb-3">
        <h2>Modelled policy impact</h2>
        <p>Each stricter step uses retained aggregate-report evidence only.</p>
      </div>
      <div className="grid min-w-0 gap-3">
        {assessment.impacts.length === 0 ? (
          <Surface>
            <p>No stricter policy step remains.</p>
          </Surface>
        ) : (
          assessment.impacts.map((impact) => (
            <PolicyImpact impact={impact} key={impact.targetPolicy} />
          ))
        )}
      </div>

      {(assessment.blockedSpoofing?.length ?? 0) === 0 ? null : (
        <Surface>
          <h2>Blocked spoofing and suspected spoofing</h2>
          <p>
            Wholly DMARC-failing sources without a legitimate-sender decision are not rollout
            blockers. These are suspected spoofing, not proof of sender intent. Published policy is
            not proof of receiver disposition.
          </p>
          <ul>
            {assessment.blockedSpoofing.map((source) => (
              <li key={source.sourceIp}>
                <code>{source.sourceIp}</code>: {String(source.messageCount)} failing messages;{" "}
                {String(source.blockedMessages)} reported rejected or quarantined.
              </li>
            ))}
          </ul>
        </Surface>
      )}
    </div>
  );
}

function NextRecord({ assessment }) {
  const { nextStep, nextAction } = assessment;
  const publishable = canPublishNextRecord(assessment);
  return (
    <Surface
      className="grid min-w-0 gap-3 border-t-2 border-primary"
      aria-labelledby="rollout-next-record"
    >
      <div>
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Read-only DNS handoff
        </p>
        <h2 id="rollout-next-record">Next DNS record</h2>
      </div>
      {nextAction === null ? (
        <p>{nextStep?.reason ?? "No next record is available for the current policy stage."}</p>
      ) : (
        <>
          <p className="font-semibold">
            {publishable ? nextStepLabel(assessment) : "Wait before publishing"}
          </p>
          <p>
            {publishable
              ? ""
              : "This is the proposed record, not a recommendation to publish now. "}
            {nextAction.mode === "delegated" ? "Delegated publication is configured. " : ""}
            This view does not change policy.
          </p>
          <dl className="grid min-w-0 gap-3 border border-border bg-canvas p-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
            <div className="min-w-0">
              <dt>DNS name</dt>
              <dd>
                <code className="[overflow-wrap:anywhere]">{nextAction.recordName}</code>
              </dd>
            </div>
            <div>
              <dt>Type</dt>
              <dd>
                <code>{nextAction.recordType}</code>
              </dd>
            </div>
            <div className="min-w-0">
              <dt>Value</dt>
              <dd>
                <code className="[overflow-wrap:anywhere]">{nextAction.recordValue}</code>
              </dd>
            </div>
          </dl>
        </>
      )}
      {nextStep === null ? null : (
        <details className="border-t border-border pt-2">
          <summary className="cursor-pointer font-medium">Before you publish</summary>
          <p className="mt-2">{nextStep.reason}</p>
          {nextStep.prerequisites.length === 0 ? null : (
            <ul className="list-disc ps-5">
              {nextStep.prerequisites.map((prerequisite) => (
                <li key={prerequisite}>{prerequisite}</li>
              ))}
            </ul>
          )}
        </details>
      )}
    </Surface>
  );
}

function remediationSourceKey({ platform, sourceIp }) {
  return platform === null ? `address:${sourceIp}` : `catalogue:${platform.platformKey}`;
}

function groupBlockers({ blockers, senderRemediations }) {
  const remediationsByAddress = blockers.some(
    ({ sourceIp, sourceEntityKey }) => sourceIp !== null && sourceEntityKey === null,
  )
    ? new Map(senderRemediations.map((item) => [item.sourceIp, remediationSourceKey(item)]))
    : null;
  const groups = new Map();
  for (const blocker of blockers) {
    const address = blocker.sourceIp;
    const key =
      blocker.sourceEntityKey ??
      (address === null
        ? `prerequisite:${blocker.id}`
        : (remediationsByAddress?.get(address) ?? `address:${address}`));
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [blocker]);
    else group.push(blocker);
  }
  return groups;
}

function BlockerReviews({ assessment, groups }) {
  const sources = new Map();
  const prerequisites = [];
  const addressKeys = new Map();
  for (const [key, blockers] of groups) {
    if (key.startsWith("prerequisite:")) {
      prerequisites.push(...blockers);
    } else {
      for (const { sourceIp } of blockers) {
        if (sourceIp !== null) addressKeys.set(sourceIp, key);
      }
      const { sourceEntityName, sender, sourceIp } = blockers[0];
      sources.set(key, {
        name: sourceEntityName,
        fallback: sender ?? sourceIp,
        blockers,
        addresses: [],
      });
    }
  }
  for (const remediation of assessment.senderRemediations) {
    const key = addressKeys.get(remediation.sourceIp) ?? remediationSourceKey(remediation);
    const { platform, sender, sourceIp } = remediation;
    let source = sources.get(key);
    if (source === undefined) {
      source = {
        name: platform?.platformName ?? null,
        fallback: sender ?? sourceIp,
        blockers: [],
        addresses: [],
      };
      sources.set(key, source);
    }
    source.name ??= platform?.platformName ?? null;
    source.addresses.push(remediation);
  }
  return (
    <section className="grid min-w-0 gap-3" aria-labelledby="rollout-blockers">
      <h2 id="rollout-blockers">Blockers and prerequisites</h2>
      {groups.size === 0 ? (
        <Surface>
          <StatusLabel tone="success">No blockers found</StatusLabel>
          <p>{assessment.readiness.basis}</p>
        </Surface>
      ) : null}
      {prerequisites.map((blocker) => (
        <Surface key={blocker.id}>
          <BlockerReason blocker={blocker} />
        </Surface>
      ))}
      {sources.size === 0 ? null : (
        <h3>
          {assessment.senderRemediations.some(({ blocking }) => blocking)
            ? "Blocking sender remediation"
            : "Sender decisions"}
        </h3>
      )}
      {assessment.senderRemediations.some(needsSenderRecord) ? (
        <section
          aria-label={rolloutRecordCopy.heading}
          className={calloutClass({ density: "compact", className: "text-sm text-ink-soft" })}
        >
          <h3 className="font-semibold text-ink">{rolloutRecordCopy.heading}</h3>
          <p>{rolloutRecordCopy.explanation}</p>
        </section>
      ) : null}
      {[...sources].map(([key, source], index) => (
        <SourceReview key={key} source={source} headingId={`rollout-source-${String(index)}`} />
      ))}
    </section>
  );
}

function SourceReview({ source, headingId }) {
  const { name, fallback, blockers, addresses } = source;
  const entityReasons = blockers.filter(({ sourceIp }) => sourceIp === null);
  const addressReasons = blockers.filter(({ sourceIp }) => sourceIp !== null);
  const hasDecisionBlocker = blockers.some(({ kind }) => isDecisionBlocker(kind));
  const needsDecision =
    hasDecisionBlocker || addresses.some(({ decision }) => decision === "unreviewed");
  return (
    <Surface className="grid min-w-0 gap-2" aria-labelledby={headingId}>
      <h4 className="font-semibold [overflow-wrap:anywhere]" id={headingId}>
        {name ?? fallback}
      </h4>
      {needsDecision ? <StatusLabel>Decision needed</StatusLabel> : null}
      <BlockerReasons blockers={entityReasons} />
      {addressReasons.length > 0 ? (
        <details className="min-w-0 border-t border-border pt-2">
          <summary className="cursor-pointer font-medium">Review address blockers</summary>
          <BlockerReasons blockers={addressReasons} />
        </details>
      ) : null}
      {addresses.length > 0 ? (
        <details className="min-w-0 border-t border-border pt-2">
          <summary className="cursor-pointer font-medium">
            {`Review ${addresses.length.toLocaleString("en-GB")} ${addresses.length === 1 ? "address" : "addresses"}`}
          </summary>
          <ul className="divide-y divide-border">
            {addresses.map((remediation) => (
              <li className="py-3" key={remediation.sourceIp}>
                <SenderRemediation remediation={remediation} />
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Surface>
  );
}

function isDecisionBlocker(kind) {
  return kind === "source-entity-decision" || kind === "unidentified-sender";
}

function BlockerReasons({ blockers }) {
  if (blockers.length === 0) return null;
  return (
    <ul className="grid gap-2">
      {blockers.map((blocker) => (
        <li key={blocker.id}>
          <BlockerReason blocker={blocker} />
        </li>
      ))}
    </ul>
  );
}

function BlockerReason({ blocker }) {
  const domainPrerequisite = blocker.sourceIp === null && blocker.sourceEntityKey === null;
  return (
    <div className="grid min-w-0 gap-1">
      {isDecisionBlocker(blocker.kind) ? null : (
        <StatusLabel
          tone={domainPrerequisite && blocker.severity === "critical" ? "ember" : "warn"}
        >
          {blocker.kind.replaceAll("-", " ")}
        </StatusLabel>
      )}
      <p className="font-medium [overflow-wrap:anywhere]">{blocker.detail}</p>
      <p className="[overflow-wrap:anywhere]">{blocker.remediation}</p>
      <a className="inline-link w-fit" href={blocker.remediationHref}>
        Review remediation
      </a>
    </div>
  );
}

export function sourceRemediationHref(sourceIp) {
  return `/sources/${encodeURIComponent(sourceIp)}#platform-remediation`;
}

function needsSenderRecord({ blocking, progress, exactRecords }) {
  return blocking && progress !== "dismissed-illegitimate" && exactRecords.length === 0;
}

function SenderRemediation({ remediation }) {
  const progress = progressPresentation(remediation.progress);
  const sourceHref = sourceRemediationHref(remediation.sourceIp);
  return (
    <div className="grid min-w-0 gap-2">
      <p className="font-medium [overflow-wrap:anywhere]">
        <code>{remediation.sourceIp}</code>
        {remediation.sender === null ? "" : ` · ${remediation.sender}`}
        {remediation.rank === null ? "" : ` · Priority ${String(remediation.rank)}`}
      </p>
      {remediation.decision === "unreviewed" ? null : (
        <StatusLabel tone={progress.tone}>{progress.label}</StatusLabel>
      )}
      <p>
        {remediation.messageCount.toLocaleString("en-GB")} messages observed.
        {remediation.blockerKinds.length === 0
          ? ""
          : ` Blocking evidence: ${remediation.blockerKinds
              .map((kind) => kind.replaceAll("-", " "))
              .join(", ")}.`}
      </p>
      {rolloutRecordCopy.repeatedDetails.includes(remediation.detail) ? null : (
        <p>{remediation.detail}</p>
      )}

      {remediation.progress === "dismissed-illegitimate" ? (
        <p
          className={calloutClass({
            surface: "canvas",
            density: "compact",
            className: "text-sm text-ink-soft",
          })}
          role="note"
        >
          This sender is recorded as unauthorized through the existing source decision. It is
          dismissed from remediation, not counted as fixed.
        </p>
      ) : !remediation.blocking ? (
        <p>No authentication remediation is currently blocking rollout for this address.</p>
      ) : needsSenderRecord(remediation) ? (
        <p className="text-sm font-medium text-ink-soft">{rolloutRecordCopy.status}</p>
      ) : (
        <div className="grid min-w-0 gap-3">
          {remediation.exactRecords.map((record) => (
            <div
              className={calloutClass({
                surface: "canvas",
                density: "compact",
                className: "text-sm text-ink-soft",
              })}
              key={`${record.kind}:${record.recordName}:${record.value}`}
            >
              <p>{record.instruction}</p>
              <p className="[overflow-wrap:anywhere]">
                <code>{record.recordName}</code> {record.recordType} <code>{record.value}</code>
              </p>
              <p className="text-sm text-ink-muted">
                Evidence observed {formatDate(record.observedAt)}.
              </p>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <a className="inline-link" href={sourceHref}>
          Review source decision
        </a>
        {remediation.platform?.guidanceUrl === null || remediation.platform === null ? null : (
          <a
            className="inline-link [overflow-wrap:anywhere]"
            href={remediation.platform.guidanceUrl}
            target="_blank"
            rel="noreferrer"
          >
            Authentication setup for {remediation.platform.platformName}
          </a>
        )}
      </div>
    </div>
  );
}

function progressPresentation(progress) {
  if (progress === "in-progress") {
    return { tone: "warn", label: "In progress" };
  }
  if (progress === "resolved") {
    return { tone: "success", label: "Resolved" };
  }
  if (progress === "dismissed-illegitimate") {
    return { tone: "neutral", label: "Dismissed as illegitimate" };
  }
  return { tone: "neutral", label: "Needs review" };
}

function formatDate(value) {
  return formatOperatorTimestamp(value);
}

function PolicyImpact({ impact }) {
  const unavailable = impact.evidenceState === "unavailable";
  return (
    <Surface>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3>If p={impact.targetPolicy} had been enforced</h3>
        <StatusLabel tone={unavailable ? "neutral" : "info"}>
          {unavailable
            ? "Impact unavailable"
            : `${String(impact.affectedMessages)} messages affected`}
        </StatusLabel>
      </div>
      <p>{impact.detail}</p>
      {unavailable ? null : (
        <>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt>Observed</dt>
              <dd>{String(impact.observedMessages)}</dd>
            </div>
            <div>
              <dt>Evaluated</dt>
              <dd>{String(impact.evaluatedMessages)}</dd>
            </div>
            <div>
              <dt>Unknown</dt>
              <dd>{String(impact.unknownMessages)}</dd>
            </div>
          </dl>
          {impact.affectedSenders.length === 0 ? (
            <p>No evaluated sender would have been affected.</p>
          ) : (
            <ul>
              {impact.affectedSenders.map((sender) => (
                <li key={`${sender.sourceIp}:${sender.sender}`}>
                  <code>{sender.sourceIp}</code> ({sender.sender}):{" "}
                  <strong>{String(sender.messageCount)} messages</strong>. {sender.reason}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Surface>
  );
}

function recommendationStatus(assessment, count) {
  if (assessment.nextStep?.kind === "publish-monitoring")
    return { tone: "neutral", label: "Start monitoring" };
  if (assessment.readiness.state === "ready") {
    return { tone: "success", label: "Ready" };
  }
  if (assessment.readiness.state === "cannot-evaluate") {
    return { tone: "neutral", label: "Cannot evaluate" };
  }
  if (assessment.readiness.state === "maintain-and-verify") {
    return { tone: count === 0 ? "success" : "warn", label: "Maintain and verify" };
  }
  return { tone: "neutral", label: "Not ready" };
}

function mechanismLabel(stage) {
  if (stage.mechanism === "legacy-pct") {
    return `Legacy percentage sampling${stage.pct === null ? "" : ` (${String(stage.pct)}%)`}`;
  }
  if (stage.mechanism === "current-t") {
    return `Current binary testing tag${stage.testing === null ? "" : ` (t=${stage.testing})`}`;
  }
  return "No transitional mechanism";
}

function mechanismGuidance(stage) {
  if (stage.mechanism === "legacy-pct") {
    return "This domain still uses legacy percentage sampling. Current DMARC policy transitions are binary, so the next step replaces the percentage ramp rather than extending it.";
  }
  if (stage.mechanism === "current-t") {
    return "Current DMARC uses a binary testing tag. Percentage sampling is no longer available, so readiness must be established before the all-or-nothing policy step.";
  }
  return "Percentage sampling is not available for a new rollout. Readiness evidence therefore gates the full policy step.";
}

function isRolloutAssessment(value) {
  return (
    isObject(value) &&
    nonEmptyString(value.policyDomain) &&
    isObservationWindow(value.observationWindow) &&
    isStage(value.currentStage) &&
    (value.nextStep === null || isNextStep(value.nextStep)) &&
    (value.nextAction === null || isNextAction(value.nextAction)) &&
    recommendations.has(value.recommendation) &&
    nonEmptyString(value.recommendationDetail) &&
    isReadiness(value.readiness) &&
    Array.isArray(value.blockers) &&
    value.blockers.every(isBlocker) &&
    Array.isArray(value.senderRemediations) &&
    isSenderRemediationList(value.senderRemediations) &&
    Array.isArray(value.impacts) &&
    value.impacts.every(isImpact) &&
    (value.blockedSpoofing === undefined ||
      (Array.isArray(value.blockedSpoofing) &&
        value.blockedSpoofing.every(
          (source) =>
            isObject(source) &&
            nonEmptyString(source.sourceIp) &&
            nonNegativeInteger(source.messageCount) &&
            nonNegativeInteger(source.blockedMessages) &&
            source.blockedMessages <= source.messageCount,
        ))) &&
    Array.isArray(value.warnings) &&
    value.warnings.every((warning) => typeof warning === "string")
  );
}

function isSenderRemediationList(values) {
  if (!values.every(isSenderRemediation)) return false;
  const sourceIps = new Set();
  let activeCount = 0;
  let previousVolume = Number.POSITIVE_INFINITY;
  let reachedNonBlocking = false;
  for (const value of values) {
    if (sourceIps.has(value.sourceIp)) return false;
    sourceIps.add(value.sourceIp);
    if (!value.blocking) {
      reachedNonBlocking = true;
      continue;
    }
    if (reachedNonBlocking) return false;
    activeCount += 1;
    if (value.rank !== activeCount || value.messageCount > previousVolume) {
      return false;
    }
    previousVolume = value.messageCount;
  }
  return true;
}

function isSenderRemediation(value) {
  return (
    isObject(value) &&
    ((value.blocking === true && Number.isSafeInteger(value.rank) && value.rank > 0) ||
      (value.blocking === false && value.rank === null)) &&
    nonEmptyString(value.sourceIp) &&
    optionalString(value.sender) &&
    nonNegativeInteger(value.messageCount) &&
    Array.isArray(value.blockerKinds) &&
    value.blockerKinds.every((kind) => blockerKinds.has(kind)) &&
    sourceDecisions.has(value.decision) &&
    remediationProgress.has(value.progress) &&
    remediationAvailability.has(value.availability) &&
    (value.platform === null || isRemediationPlatform(value.platform)) &&
    Array.isArray(value.exactRecords) &&
    value.exactRecords.every(isRemediationRecord) &&
    (value.availability === "exact"
      ? value.exactRecords.length > 0
      : value.exactRecords.length === 0) &&
    nonEmptyString(value.detail)
  );
}

function isRemediationPlatform(value) {
  return (
    isObject(value) &&
    nonEmptyString(value.platformKey) &&
    nonEmptyString(value.platformName) &&
    (value.guidanceUrl === null || isHttpsUrl(value.guidanceUrl))
  );
}

function isRemediationRecord(value) {
  return (
    isObject(value) &&
    (value.kind === "spf-include" || value.kind === "dkim-record") &&
    nonEmptyString(value.recordName) &&
    value.recordType === "TXT" &&
    nonEmptyString(value.value) &&
    nonEmptyString(value.instruction) &&
    (value.provenance === "versioned-platform-spf" ||
      value.provenance === "stored-dkim-snapshot") &&
    validTimestamp(value.observedAt)
  );
}

function isHttpsUrl(value) {
  try {
    return new globalThis.URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isObservationWindow(value) {
  return (
    isObject(value) &&
    optionalTimestamp(value.observedSince) &&
    optionalTimestamp(value.observedUntil) &&
    nonNegativeInteger(value.observedDays) &&
    value.minimumDays === 30 &&
    typeof value.adequate === "boolean" &&
    nonEmptyString(value.detail)
  );
}

function isStage(value) {
  return (
    isObject(value) &&
    stageKinds.has(value.kind) &&
    nonEmptyString(value.label) &&
    optionalPolicy(value.policy) &&
    optionalPolicy(value.effectivePolicy) &&
    stageMechanisms.has(value.mechanism) &&
    (value.pct === null || (nonNegativeInteger(value.pct) && value.pct <= 100)) &&
    (value.testing === null || value.testing === "y" || value.testing === "n") &&
    validTimestamp(value.observedAt) &&
    optionalTimestamp(value.enteredAt) &&
    (value.daysInStage === null || nonNegativeInteger(value.daysInStage)) &&
    typeof value.isStalled === "boolean"
  );
}

function isNextStep(value) {
  return (
    isObject(value) &&
    ["advance-policy", "exit-testing", "replace-legacy-sampling", "publish-monitoring"].includes(
      value.kind,
    ) &&
    optionalPolicy(value.fromPolicy) &&
    policies.has(value.targetPolicy) &&
    value.targetTesting === "n" &&
    nonEmptyString(value.recordName) &&
    nonEmptyString(value.recordValue) &&
    nonEmptyString(value.reason) &&
    Array.isArray(value.prerequisites) &&
    value.prerequisites.every(nonEmptyString)
  );
}

function isNextAction(value) {
  return (
    isObject(value) &&
    ["apply-delegated-policy", "publish-dns-record"].includes(value.kind) &&
    ["delegated", "dns"].includes(value.mode) &&
    nonEmptyString(value.recordName) &&
    value.recordType === "TXT" &&
    nonEmptyString(value.recordValue) &&
    policies.has(value.targetPolicy) &&
    typeof value.blocked === "boolean" &&
    Array.isArray(value.blockedBy) &&
    value.blockedBy.every(nonEmptyString)
  );
}

function isReadiness(value) {
  return (
    isObject(value) &&
    readinessStates.has(value.state) &&
    typeof value.suitableForEnforcement === "boolean" &&
    value.conservative === true &&
    typeof value.hasObservedSources === "boolean" &&
    nonNegativeInteger(value.blockingSourceCount) &&
    nonEmptyString(value.basis) &&
    Array.isArray(value.blockers) &&
    value.blockers.every(isBlocker)
  );
}

function isBlocker(value) {
  return (
    isObject(value) &&
    nonEmptyString(value.id) &&
    blockerKinds.has(value.kind) &&
    blockerSeverities.has(value.severity) &&
    optionalString(value.sourceIp) &&
    optionalString(value.sender) &&
    (value.messageCount === null || nonNegativeInteger(value.messageCount)) &&
    optionalString(value.sourceEntityKey) &&
    optionalString(value.sourceEntityName) &&
    nonEmptyString(value.detail) &&
    nonEmptyString(value.remediation) &&
    localPath(value.remediationHref)
  );
}

function isImpact(value) {
  return (
    isObject(value) &&
    (value.targetPolicy === "quarantine" || value.targetPolicy === "reject") &&
    (value.evidenceState === "available" || value.evidenceState === "unavailable") &&
    nonNegativeInteger(value.observedMessages) &&
    nonNegativeInteger(value.evaluatedMessages) &&
    nonNegativeInteger(value.failedMessages) &&
    nonNegativeInteger(value.unknownMessages) &&
    ((value.evidenceState === "unavailable" && value.affectedMessages === null) ||
      (value.evidenceState === "available" && nonNegativeInteger(value.affectedMessages))) &&
    Array.isArray(value.affectedSenders) &&
    value.affectedSenders.every(isImpactSender) &&
    nonEmptyString(value.detail)
  );
}

function isImpactSender(value) {
  return (
    isObject(value) &&
    nonEmptyString(value.sourceIp) &&
    nonEmptyString(value.sender) &&
    nonNegativeInteger(value.messageCount) &&
    nonEmptyString(value.reason)
  );
}

function optionalPolicy(value) {
  return value === null || policies.has(value);
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function optionalString(value) {
  return value === null || nonEmptyString(value);
}

function localPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//");
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function optionalTimestamp(value) {
  return value === null || validTimestamp(value);
}

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
