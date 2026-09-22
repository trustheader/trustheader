import { StatusWord } from "@m7kni/ui";

import { Button, ErrorState } from "./shell-primitives.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

const orderedStepIds = [
  "monitoring",
  "report-routing",
  "first-report",
  "source-classification",
  "enforcement-readiness",
];
const stepStates = new Set(["complete", "action-needed", "waiting", "unavailable"]);
const stateLabels = {
  complete: "Complete",
  "action-needed": "Action needed",
  waiting: "Waiting for evidence",
  unavailable: "Could not be evaluated",
};
export function setupJourneyPath(domain) {
  return `/api/v1/setup-journey?policyDomain=${encodeURIComponent(domain)}`;
}

export function setupJourneyState(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.policyDomain !== "string" ||
    !["central", "per-zone"].includes(value.ingestMode) ||
    !Array.isArray(value.steps) ||
    value.steps.length !== orderedStepIds.length
  ) {
    return null;
  }
  for (const [index, step] of value.steps.entries()) {
    if (
      step === null ||
      typeof step !== "object" ||
      Array.isArray(step) ||
      step.id !== orderedStepIds[index] ||
      !stepStates.has(step.state) ||
      typeof step.title !== "string" ||
      step.title.trim() === "" ||
      typeof step.detail !== "string" ||
      step.detail.trim() === "" ||
      !validStepAction(step.state, step.action)
    ) {
      return null;
    }
  }
  return value;
}

export default function DomainJourneyPage({ domain }) {
  const normalizedDomain = typeof domain === "string" ? domain.trim().toLowerCase() : "";
  const state = useSurface(normalizedDomain === "" ? null : setupJourneyPath(normalizedDomain));

  return (
    <section
      aria-label="Setup journey"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-setup-journey"
      data-v2-detail="domain-journey"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Domain onboarding
        </p>
        <h1 className="mt-1 text-lg font-semibold">
          Setup journey for {normalizedDomain || "this domain"}
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Each step comes from stored domain, DNS, report, source and rollout evidence. Waiting or
          unavailable evidence is never shown as complete.
        </p>
      </header>
      {state.status !== "ready" ? (
        <SurfaceState state={state} onRetry={state.retry} />
      ) : (
        <SetupJourney
          data={setupJourneyState(state.data)}
          domain={normalizedDomain}
          onRetry={state.retry}
        />
      )}
    </section>
  );
}

export function SetupJourney({ data, domain, onRetry = undefined }) {
  if (data === null || data.policyDomain !== domain) {
    return (
      <ErrorState
        title="Setup journey could not be read"
        action={
          typeof onRetry === "function" ? (
            <Button aria-label="Retry loading the setup journey" onClick={onRetry}>
              Try again
            </Button>
          ) : null
        }
      >
        <p>The domain setup response was invalid or belonged to another domain.</p>
      </ErrorState>
    );
  }
  const central = data.ingestMode === "central";
  return (
    <div
      className="grid min-w-0 gap-6"
      data-setup-journey="populated"
      data-ingest-mode={data.ingestMode}
    >
      <section
        className="border-y border-border bg-surface px-6 py-4"
        aria-label="Report routing mode"
      >
        <h2 className="text-sm font-semibold">
          {central ? "Central reporting address" : "Direct inbound mail"}
        </h2>
        <p className="mt-1 text-sm text-ink-soft">
          {central
            ? "Receivers send to the domain's token at the configured reporting domain. Stored DNS verification proves the records; a receipt proves a receiver used them."
            : "Receivers send directly to this monitored domain. The operator must run inbound mail, so DNS verification alone cannot prove that mail path works."}
        </p>
      </section>
      <ol className="grid" aria-label={`Ordered setup journey for ${domain}`}>
        {data.steps.map((step, index) => (
          <li
            className="grid gap-2 border-t border-border py-4 first:border-t-0 first:pt-0"
            key={step.id}
            data-journey-step={step.id}
            data-step-state={step.state}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                  Step {String(index + 1)}
                </p>
                <h2 className="mt-1 text-sm font-semibold">{step.title}</h2>
              </div>
              <JourneyStatus state={step.state} />
            </div>
            <p className="text-sm text-ink-soft">{step.detail}</p>
            {step.action === null ? null : (
              <a
                className="w-fit text-sm font-medium text-ink underline decoration-border hover:decoration-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                href={step.action.href}
              >
                {step.action.label}
              </a>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function JourneyStatus({ state }) {
  if (state === "complete") return <StatusWord note={stateLabels[state]} status="ok" />;
  if (state === "action-needed") return <StatusWord note={stateLabels[state]} status="warn" />;
  return (
    <span
      className="inline-flex items-baseline gap-2 text-xs text-ink-muted"
      data-v2-status-word="journey"
    >
      <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em]">
        {state === "waiting" ? "▫ INFO" : "○ SKIPPED"}
      </span>
      <span>{stateLabels[state]}</span>
    </span>
  );
}

function validStepAction(state, action) {
  if (state === "complete") return action === null;
  return (
    action !== null &&
    typeof action === "object" &&
    !Array.isArray(action) &&
    typeof action.label === "string" &&
    action.label.trim() !== "" &&
    typeof action.href === "string" &&
    action.href.startsWith("/") &&
    !action.href.startsWith("//")
  );
}
