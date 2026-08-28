import { Button, ErrorState, Panel, StatusPill } from "./design-system.jsx";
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
const stateTones = {
  complete: "success",
  "action-needed": "ember",
  waiting: "neutral",
  unavailable: "warn",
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
    <section aria-label="Setup journey" data-screen="domain-setup-journey">
      <p className="eyebrow">Domain onboarding</p>
      <h1>Setup journey for {normalizedDomain || "this domain"}</h1>
      <p>
        Each step comes from stored domain, DNS, report, source and rollout evidence. Waiting or
        unavailable evidence is never shown as complete.
      </p>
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
    <div data-setup-journey="populated" data-ingest-mode={data.ingestMode}>
      <Panel aria-label="Report routing mode">
        <h2>{central ? "Central reporting address" : "Direct inbound mail"}</h2>
        <p>
          {central
            ? "Receivers send to the domain's token at the configured reporting domain. Stored DNS verification proves the records; a receipt proves a receiver used them."
            : "Receivers send directly to this monitored domain. The operator must run inbound mail, so DNS verification alone cannot prove that mail path works."}
        </p>
      </Panel>
      <ol className="panel-stack" aria-label={`Ordered setup journey for ${domain}`}>
        {data.steps.map((step, index) => (
          <Panel as="li" key={step.id} data-journey-step={step.id} data-step-state={step.state}>
            <div className="panel-heading-row">
              <div>
                <p className="eyebrow">Step {String(index + 1)}</p>
                <h2>{step.title}</h2>
              </div>
              <StatusPill tone={stateTones[step.state]}>{stateLabels[step.state]}</StatusPill>
            </div>
            <p>{step.detail}</p>
            {step.action === null ? null : (
              <Button as="a" intent="secondary" href={step.action.href}>
                {step.action.label}
              </Button>
            )}
          </Panel>
        ))}
      </ol>
    </div>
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
