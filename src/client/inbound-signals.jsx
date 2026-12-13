import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { inboundChannelLabel, useInboundChannelLabels } from "./inbound-channel-labels.js";
import { InboundEvidenceNotes, InboundSubnav, inboundExtractionLoss } from "./inbound-coverage.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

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
  const [state, setState] = useState(
    /** @type {{status:string,signals?:{receivingChannelId:string}[],quality?:{channels:object[]},extractionLoss?:object,detail?:string}} */ ({
      status: "loading",
    }),
  );
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void request(inboundSignalsPath, { headers: { accept: "application/json" } })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (
          !response.ok ||
          body?.status !== "ok" ||
          !Array.isArray(body.data?.signals) ||
          inboundExtractionLoss(body.data?.extractionLoss) === null
        )
          throw new Error(body?.error?.message ?? "Inbound signals are unavailable.");
        if (!cancelled)
          setState({
            status: "ready",
            signals: body.data.signals,
            quality: body.data.quality,
            extractionLoss: body.data.extractionLoss,
          });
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
  const ready = state.status === "ready" ? state : null;
  const channelDirectory = useInboundChannelLabels(
    request,
    Boolean(
      ready?.quality?.channels?.length ||
        ready?.signals.some((signal) => signal.receivingChannelId != null),
    ),
  );
  return (
    <section
      aria-labelledby="inbound-signals-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="inbound-signals"
      data-v2-list="inbound-signals"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Inbound analysis
        </p>
        <h1 className="text-lg font-semibold text-ink" id="inbound-signals-heading">
          Signals
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Retained header evidence only. Coverage is incomplete and signals do not prove intent.
        </p>
      </header>
      <InboundSubnav current="signals" />
      <InboundSignalsState
        state={state}
        onRetry={() => retryInboundSignals(setState, setRetryToken)}
      />
      {ready === null ? null : (
        <p className="border-y border-border bg-surface px-4 py-3 text-sm text-ink-soft sm:px-6">
          <strong className="font-mono text-lg text-ink">{ready.signals.length}</strong>{" "}
          {ready.signals.length === 1 ? "signal" : "signals"} from retained evidence
        </p>
      )}
      <InboundEvidenceNotes
        channelDirectory={channelDirectory}
        extractionLoss={ready?.extractionLoss}
        quality={ready?.quality}
      />
      {state.status === "ready" && state.signals.length === 0 ? (
        <section className={calloutClass()} role="status">
          <h2 className="text-sm font-semibold text-ink">No inbound signals</h2>
          <p className="mt-1 text-sm text-ink-soft">
            No signal has been derived from retained evidence.
          </p>
          <div className="mt-3 flex flex-wrap gap-3 text-sm">
            <a
              className="font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
              href="/inbound"
            >
              Review correspondents
            </a>
            <a
              className="font-medium text-ink underline decoration-strong underline-offset-4 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
              href="/inbound/setup"
            >
              Configure inbound setup
            </a>
          </div>
        </section>
      ) : null}
      {state.status === "ready" && state.signals.length > 0 ? (
        <SignalList channelDirectory={channelDirectory} signals={state.signals} />
      ) : null}
    </section>
  );
}

export function InboundSignalsState({ state, onRetry }) {
  if (state.status === "loading") return <RouteLoadingState label="Loading inbound signals" />;
  if (state.status === "error")
    return (
      <ErrorState
        title="Inbound signals are unavailable"
        action={
          <Button aria-label="Try again to load inbound signals" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {state.detail}
      </ErrorState>
    );
  return null;
}

export function SignalList({ signals, channelDirectory }) {
  return (
    <div
      aria-label="Inbound signals"
      className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      role="region"
      tabIndex={0}
    >
      <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
        <caption className="sr-only">Inbound signals</caption>
        <thead className="text-left text-xs font-medium text-ink-muted">
          <tr>
            <th className="border-b border-border px-6 py-2 text-left" scope="col">
              Signal
            </th>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              Correspondent
            </th>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              Observed
            </th>
            <th className="border-b border-border px-6 py-2 text-left" scope="col">
              Meaning
            </th>
          </tr>
        </thead>
        <tbody>
          {signals.map((signal) => (
            <tr
              className="border-t border-border align-top hover:bg-hover"
              data-inbound-signal={signal.kind}
              key={signal.id}
            >
              <th className="px-6 py-3 text-left font-semibold text-ink" scope="row">
                {labels[signal.kind] ?? "Inbound signal"}
              </th>
              <td className="px-2 py-3">
                <a
                  className={`font-mono text-xs font-semibold underline decoration-strong underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 ${signal.kind === "not-assessable" ? "text-warn" : "text-primary"}`}
                  href={`/inbound/correspondents/${encodeURIComponent(signal.subjectCorrespondentDomain)}`}
                >
                  {signal.subjectCorrespondentDomain}
                </a>
              </td>
              <td className="px-2 py-3">
                {typeof signal.observedAt === "string"
                  ? `Observed ${formatOperatorTimestamp(signal.observedAt)}.`
                  : "Observation time unavailable."}
              </td>
              <td className="px-6 py-3">
                Receiving channel:{" "}
                {inboundChannelLabel(signal.receivingChannelId, channelDirectory)}.
                {signal.receivingChannelId != null &&
                channelDirectory?.labels?.has(signal.receivingChannelId)
                  ? " Label from current setup."
                  : ""}{" "}
                Event-time quality: {signal.qualityState ?? "unavailable"}.
                {signal.kind === "not-assessable"
                  ? "This evidence is excluded from inbound scores and rates."
                  : signal.kind === "newly-registered"
                    ? "The registration date is an RDAP observation carried as data, not this service's verdict."
                    : "Evidence is headers-derived only; this view does not display message bodies or subjects."}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
