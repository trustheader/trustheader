import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { InboundCoverageDisclosure, InboundVerdictQualityBanner } from "./inbound-coverage.jsx";
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  StatusPill,
} from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

export const inboundSignalsPath = "/api/v1/inbound/signals";

export function retryInboundSignals(setState, setRetryToken) {
  setState({ status: "loading" });
  setRetryToken((current) => current + 1);
}

const labels = {
  "self-spoof": "Self-spoof observed",
  lookalike: "Lookalike observed",
  "reply-to-mismatch": "Reply-To mismatch",
  "first-contact-surge": "First-contact surge",
  "newly-registered": "Newly registered sender domain",
  "not-assessable": "Not assessable",
};

export default function InboundSignalsPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void request(inboundSignalsPath, { headers: { accept: "application/json" } })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.status !== "ok" || !Array.isArray(body.data?.signals))
          throw new Error(body?.error?.message ?? "Inbound signals are unavailable.");
        if (!cancelled)
          setState({ status: "ready", signals: body.data.signals, quality: body.data.quality });
      })
      .catch((error) => {
        if (!cancelled)
          setState({
            status: "error",
            detail: error instanceof Error ? error.message : "Inbound signals are unavailable.",
          });
      });
    return () => {
      cancelled = true;
    };
  }, [request, retryToken]);
  return (
    <section data-screen="inbound-signals" aria-labelledby="inbound-signals-heading">
      <p className="eyebrow">Inbound analysis</p>
      <h1 id="inbound-signals-heading">Signals</h1>
      <p>
        Signals are derived from retained header metadata. A signal is not proof of sender intent.
      </p>
      <InboundCoverageDisclosure />
      <InboundSignalsState
        state={state}
        onRetry={() => retryInboundSignals(setState, setRetryToken)}
      />
      {state.status === "ready" ? <InboundVerdictQualityBanner quality={state.quality} /> : null}
      {state.status === "ready" && state.signals.length === 0 ? (
        <EmptyState title="No inbound signals">
          No signal has been derived from retained evidence.
        </EmptyState>
      ) : null}
      {state.status === "ready" && state.signals.length > 0 ? (
        <SignalList signals={state.signals} />
      ) : null}
    </section>
  );
}

export function InboundSignalsState({ state, onRetry }) {
  if (state.status === "loading") {
    return <LoadingState label="Loading inbound signals" count={3} />;
  }
  if (state.status === "error") {
    return (
      <ErrorState
        title="Inbound signals are unavailable"
        action={
          <Button aria-label="Retry loading inbound signals" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {state.detail}
      </ErrorState>
    );
  }
  return null;
}

export function SignalList({ signals }) {
  return (
    <ul className="panel-stack" aria-label="Inbound signals">
      {signals.map((signal) => (
        <li key={signal.id}>
          <Panel data-inbound-signal={signal.kind}>
            <h2>{labels[signal.kind] ?? "Inbound signal"}</h2>
            <p>
              <StatusPill tone={signal.kind === "not-assessable" ? "warn" : "info"}>
                {signal.subjectCorrespondentDomain}
              </StatusPill>
            </p>
            <p>
              {typeof signal.observedAt === "string"
                ? `Observed ${formatOperatorTimestamp(signal.observedAt)}.`
                : "Observation time unavailable."}
            </p>
            {signal.kind === "not-assessable" ? (
              <p>This evidence is excluded from inbound scores and rates.</p>
            ) : signal.kind === "newly-registered" ? (
              <p>
                The registration date is an RDAP observation carried as data, not this service's
                verdict.
              </p>
            ) : (
              <p>
                Evidence is headers-derived only; this view does not display message bodies or
                subjects.
              </p>
            )}
          </Panel>
        </li>
      ))}
    </ul>
  );
}
