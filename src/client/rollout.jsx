import { StatusWord, Button as UiButton } from "@m7kni/ui";
import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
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
        ○ {children}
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
  const refresh = useCallback(async (signal) => {
    setState({ status: "loading" });
    try {
      setState({
        status: "ready",
        assessments: await loadRollout(defaultFetch, signal),
      });
    } catch (error) {
      if (error?.name === "AbortError") return;
      setState({
        status: "error",
        detail: error instanceof Error ? error.message : "Rollout guidance could not be loaded.",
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
          action={<Button onClick={() => void refresh()}>Try again</Button>}
        >
          <p>{state.detail}</p>
        </ErrorState>
      </div>
    );
  }
  return <RolloutView assessments={state.assessments} />;
}

export function RolloutView({ assessments }) {
  if (assessments.length === 0) {
    return (
      <div data-screen="rollout">
        <PageHeading />
        <RolloutGuidance />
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
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-6 text-ink" data-screen="rollout" data-v2-findings="rollout">
      <PageHeading />
      <RolloutGuidance />
      <div className="grid min-w-0 gap-3" role="group" aria-label="Domain rollout summaries">
        {assessments.map((assessment, index) => {
          const status = recommendationStatus(assessment);
          return (
            <Surface key={assessment.policyDomain}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2>{assessment.policyDomain}</h2>
                  <StatusLabel tone={status.tone}>{status.label}</StatusLabel>
                </div>
                <Button as="a" intent="secondary" href={`#rollout-assessment-${String(index + 1)}`}>
                  Review
                </Button>
              </div>
              <p>{assessment.recommendationDetail}</p>
              <p className="text-sm text-ink-muted">
                Current stage: {assessment.currentStage.label}
                {assessment.currentStage.daysInStage === null
                  ? ""
                  : ` · ${String(assessment.currentStage.daysInStage)} days in stage`}
              </p>
            </Surface>
          );
        })}
      </div>

      {assessments.map((assessment, index) => (
        <RolloutAssessmentSection
          assessment={assessment}
          id={`rollout-assessment-${String(index + 1)}`}
          key={assessment.policyDomain}
        />
      ))}
    </div>
  );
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

function PageHeading() {
  return (
    <header className="grid min-w-0 gap-1 border-b border-border pb-5">
      <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        Guided policy rollout
      </p>
      <h1>Rollout &amp; enforcement</h1>
      <p>
        Model what moving to stricter enforcement would have done to real mail, before you do it.
        Recommendations err conservative: the cost of a wrong yes is lost legitimate mail; the cost
        of a wrong no is a delayed rollout.
      </p>
    </header>
  );
}

function RolloutAssessmentSection({ assessment, id }) {
  const status = recommendationStatus(assessment);
  const stage = assessment.currentStage;
  return (
    <section className="grid min-w-0 gap-4" id={id} aria-labelledby={`${id}-title`}>
      <div className="grid min-w-0 gap-1 border-b border-border pb-3">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Enforcement readiness assessment
        </p>
        <h2 id={`${id}-title`}>{assessment.policyDomain}</h2>
        <StatusLabel tone={status.tone}>{status.label}</StatusLabel>
      </div>

      <Surface>
        <h3>Current stage</h3>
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

      <div className="grid min-w-0 gap-1 border-b border-border pb-3">
        <h2>
          {assessment.senderRemediations.some(({ blocking }) => blocking) ||
          assessment.senderRemediations.length === 0
            ? "Blocking sender remediation"
            : "Sender decisions"}
        </h2>
        <p>
          Active blockers are ranked by observed message volume. Exact DNS guidance appears only
          when stored evidence determines it.
        </p>
      </div>
      {assessment.senderRemediations.length === 0 ? (
        <Surface>
          {assessment.blockers.some(({ sourceEntityKey }) => sourceEntityKey !== null) ? (
            <>
              <StatusLabel
                tone={
                  assessment.blockers.every(
                    ({ kind, severity }) =>
                      kind === "source-entity-decision" && severity === "warn",
                  )
                    ? "neutral"
                    : "warn"
                }
              >
                {assessment.blockers.every(
                  ({ kind, severity }) => kind === "source-entity-decision" && severity === "warn",
                )
                  ? "Decision needed"
                  : "Platform review required"}
              </StatusLabel>
              <p>Platform-level blockers are listed below; each named source is counted once.</p>
            </>
          ) : (
            <>
              <StatusLabel tone="success">No sender remediation open</StatusLabel>
              <p>No observed sender currently blocks this rollout.</p>
            </>
          )}
        </Surface>
      ) : (
        <div className="grid min-w-0 gap-3">
          {assessment.senderRemediations.map((remediation) => (
            <SenderRemediation remediation={remediation} key={remediation.sourceIp} />
          ))}
        </div>
      )}

      <div className="grid min-w-0 gap-1 border-b border-border pb-3">
        <h2>Blockers and prerequisites</h2>
      </div>
      {assessment.blockers.length === 0 ? (
        <Surface>
          <StatusLabel tone="success">No blockers found</StatusLabel>
          <p>{assessment.readiness.basis}</p>
        </Surface>
      ) : (
        <div className="grid min-w-0 gap-3">
          {assessment.blockers.map((blocker) => (
            <Surface key={blocker.id}>
              <StatusLabel
                tone={
                  blocker.kind === "source-entity-decision" && blocker.severity === "warn"
                    ? "neutral"
                    : blocker.severity === "critical"
                      ? "ember"
                      : "warn"
                }
              >
                {blocker.kind === "source-entity-decision" && blocker.severity === "warn"
                  ? "Decision needed"
                  : blocker.kind.replaceAll("-", " ")}
              </StatusLabel>
              <h3>{blocker.detail}</h3>
              <p>{blocker.remediation}</p>
              <Button as="a" intent="secondary" href={blocker.remediationHref}>
                Review remediation
              </Button>
            </Surface>
          ))}
        </div>
      )}

      {assessment.nextStep === null ? null : (
        <Surface className="grid min-w-0 gap-4">
          <h3>Next step: {assessment.nextStep.targetPolicy}</h3>
          <p>{assessment.nextStep.reason}</p>
          {assessment.nextStep.prerequisites.length === 0 ? (
            <p>No additional prerequisites were reported.</p>
          ) : (
            <ul>
              {assessment.nextStep.prerequisites.map((prerequisite) => (
                <li key={prerequisite}>{prerequisite}</li>
              ))}
            </ul>
          )}
          {assessment.nextAction === null ? null : (
            <div
              className={calloutClass({
                surface: "canvas",
                density: "compact",
                className: "text-sm text-ink-soft",
              })}
              role="note"
            >
              <p>
                This view does not change policy.{" "}
                {assessment.nextAction.mode === "delegated"
                  ? "Delegated publication is configured."
                  : "Publish the exact DNS record through the domain workflow when the blockers are resolved."}
              </p>
              <p>
                <code>{assessment.nextAction.recordName}</code> {assessment.nextAction.recordType}{" "}
                <code>{assessment.nextAction.recordValue}</code>
              </p>
            </div>
          )}
        </Surface>
      )}
    </section>
  );
}

export function sourceRemediationHref(sourceIp) {
  return `/sources/${encodeURIComponent(sourceIp)}#platform-remediation`;
}

function SenderRemediation({ remediation }) {
  const progress =
    !remediation.blocking && remediation.decision === "unreviewed"
      ? { tone: "neutral", label: "Decision needed" }
      : progressPresentation(remediation.progress);
  const sourceHref = sourceRemediationHref(remediation.sourceIp);
  return (
    <Surface>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            {remediation.decision === "unreviewed" ? "Decision needed" : "Decision recorded"}
            {remediation.rank === null ? "" : ` · Priority ${String(remediation.rank)}`}
          </p>
          <h3>
            <code>{remediation.sourceIp}</code>
            {remediation.sender === null ? "" : ` · ${remediation.sender}`}
          </h3>
        </div>
        <StatusLabel tone={progress.tone}>{progress.label}</StatusLabel>
      </div>
      <p>
        {remediation.messageCount.toLocaleString("en-GB")} messages observed.
        {remediation.blockerKinds.length === 0
          ? ""
          : ` Blocking evidence: ${remediation.blockerKinds
              .map((kind) => kind.replaceAll("-", " "))
              .join(", ")}.`}
      </p>
      <p>{remediation.detail}</p>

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
        <p>
          Review the sender decision; no authentication remediation is currently blocking rollout.
        </p>
      ) : remediation.exactRecords.length > 0 ? (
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
              <p>
                <code>{record.recordName}</code> {record.recordType} <code>{record.value}</code>
              </p>
              <p className="text-sm text-ink-muted">
                Evidence observed {formatDate(record.observedAt)}.
              </p>
            </div>
          ))}
        </div>
      ) : (
        <p
          className={calloutClass({
            surface: "canvas",
            density: "compact",
            className: "text-sm text-ink-soft",
          })}
          role="note"
        >
          Exact SPF or DKIM record unavailable. Obtain the value from the sender owner; TrustHeader
          will not infer one from a platform label.
        </p>
      )}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <Button as="a" intent="secondary" href={sourceHref}>
          Review source decision
        </Button>
        {remediation.platform?.guidanceUrl === null || remediation.platform === null ? null : (
          <Button
            as="a"
            intent="ghost"
            href={remediation.platform.guidanceUrl}
            target="_blank"
            rel="noreferrer"
          >
            Authentication setup for {remediation.platform.platformName}
          </Button>
        )}
      </div>
    </Surface>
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
  return { tone: "ember", label: "Needs review" };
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

function recommendationStatus(assessment) {
  if (assessment.nextStep?.kind === "publish-monitoring")
    return { tone: "neutral", label: "Start monitoring" };
  if (assessment.readiness.state === "ready") {
    return { tone: "success", label: "Ready" };
  }
  if (assessment.readiness.state === "cannot-evaluate") {
    return { tone: "neutral", label: "Cannot evaluate" };
  }
  if (assessment.readiness.state === "maintain-and-verify") {
    const count = assessment.blockers.length;
    return {
      tone: count === 0 ? "success" : "warn",
      label: `Maintain and verify${count === 0 ? "" : ` · ${String(count)} ${count === 1 ? "blocker" : "blockers"}`}`,
    };
  }
  if (assessment.readiness.state === "not-ready") {
    const count = assessment.blockers.length;
    return {
      tone: "ember",
      label: `Not ready · ${String(count)} ${count === 1 ? "blocker" : "blockers"}`,
    };
  }
  if (assessment.recommendation === "advance") {
    return { tone: "success", label: "Likely safe to advance" };
  }
  if (assessment.recommendation === "complete") {
    return { tone: "success", label: "Enforcement complete" };
  }
  if (assessment.recommendation === "unavailable") {
    return { tone: "neutral", label: "Unavailable" };
  }
  const count = assessment.blockers.length;
  return {
    tone: count === 0 ? "warn" : "ember",
    label: `Not yet · ${String(count)} ${count === 1 ? "blocker" : "blockers"}`,
  };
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
