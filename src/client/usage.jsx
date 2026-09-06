import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export async function loadUsage(request = defaultFetch) {
  const response = await request("/api/v1/usage");
  if (!response.ok) throw new Error("Usage data is unavailable.");
  const body = await response.json();
  if (!isUsageResponse(body)) throw new Error("Usage data is invalid.");
  return body.data;
}

export default function UsagePage({ request = defaultFetch }) {
  const [state, setState] = useState({ usage: null, error: "", loading: true });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let active = true;
    setState({ usage: null, error: "", loading: true });
    void loadUsage(request).then(
      (usage) => {
        if (active) setState({ usage, error: "", loading: false });
      },
      (error) => {
        if (active) {
          setState({
            usage: null,
            error: error instanceof Error ? error.message : "Usage unavailable.",
            loading: false,
          });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [request, retryToken]);

  if (state.loading) {
    return (
      <section
        className="grid min-w-0 gap-6 text-ink"
        data-screen="usage"
        data-v2-dashboard="usage"
      >
        <RouteLoadingState label="Loading storage and usage" />
      </section>
    );
  }
  if (state.error) {
    return (
      <section
        className="grid min-w-0 gap-6 text-ink"
        data-screen="usage"
        data-v2-dashboard="usage"
      >
        <ErrorState
          title="Storage and usage data could not load"
          action={
            <Button
              aria-label="Retry loading storage and usage data"
              onClick={() => setRetryToken((current) => current + 1)}
            >
              Try again
            </Button>
          }
        >
          {state.error}
        </ErrorState>
      </section>
    );
  }
  return <UsageView usage={state.usage} />;
}

export function UsageView({ usage }) {
  return (
    <section
      aria-labelledby="usage-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="usage"
      data-v2-dashboard="usage"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Administration
        </p>
        <h1 className="text-lg font-semibold text-ink" id="usage-heading">
          Storage and usage
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Measurements are taken when this page loads. Missing figures stay unavailable; they are
          never replaced with zero.
        </p>
      </header>

      <div
        aria-label="Scrollable measured storage table"
        className="w-full max-w-full overflow-x-auto"
        data-v2-list="usage-stores"
        role="region"
        tabIndex={0}
      >
        <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
          <caption className="sr-only">Measured storage by bound service</caption>
          <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
            <tr className="border-b border-border">
              <th className="px-5 py-3.5 text-left" scope="col">
                Store
              </th>
              <th className="px-5 py-3.5 text-left" scope="col">
                Count
              </th>
              <th className="px-5 py-3.5 text-left" scope="col">
                Bytes
              </th>
              <th className="px-5 py-3.5 text-left" scope="col">
                Retained-object trend
              </th>
            </tr>
          </thead>
          <tbody>
            {usage.stores.map((store) => (
              <tr className="border-b border-border last:border-0 hover:bg-hover" key={store.store}>
                <th className="px-5 py-3.5 text-left font-semibold text-ink" scope="row">
                  {store.label}
                </th>
                <td className="px-5 py-3.5">{measurement(store.count, "items")}</td>
                <td className="px-5 py-3.5">
                  {store.bytes === null ? "Unavailable" : formatBytes(store.bytes)}
                </td>
                <td className="px-5 py-3.5">{trendText(store.trend)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {usage.stores
        .filter((store) => store.unavailable !== null)
        .map((store) => (
          <p className="text-sm text-ink-soft" key={`${store.store}-unavailable`} role="note">
            {store.label}: {store.unavailable}
          </p>
        ))}

      <div className="grid min-w-0 gap-6 xl:grid-cols-2">
        <section
          className="min-w-0 border border-border bg-surface px-6 py-5"
          aria-labelledby="usage-consumers-heading"
        >
          <h2 className="text-md font-semibold text-ink" id="usage-consumers-heading">
            Largest monitored-domain consumers
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            These are measured D1 report-record counts. Raw archive objects and KV keys do not carry
            a monitored-domain identity, so this page does not infer an allocation for them.
          </p>
          {usage.largestConsumers.length === 0 ? (
            <p className="mt-4 text-sm text-ink-soft">
              No monitored-domain report records were measured.
            </p>
          ) : (
            <ol className="mt-4 grid gap-2 text-sm text-ink-soft">
              {usage.largestConsumers.map((consumer) => (
                <li key={`${consumer.store}-${consumer.policyDomain}`}>
                  <code className="break-all font-mono text-xs text-ink">
                    {consumer.policyDomain}
                  </code>
                  : {measurement(consumer.count, "report records")}
                </li>
              ))}
            </ol>
          )}
        </section>
        <section
          className="min-w-0 border border-border bg-surface px-6 py-5"
          aria-labelledby="usage-cost-heading"
        >
          <h2 className="text-md font-semibold text-ink" id="usage-cost-heading">
            {usage.approximateCost.label}
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            ${usage.approximateCost.amountUsd.toFixed(2)} USD per month
          </p>
          <p className="mt-1 text-sm text-ink-soft">This is an approximation, not a bill.</p>
          <ul className="mt-4 grid gap-2 text-sm text-ink-soft">
            {usage.approximateCost.assumptions.map((assumption) => (
              <li key={assumption}>{assumption}</li>
            ))}
          </ul>
        </section>
      </div>
    </section>
  );
}

function measurement(value, unit) {
  return value === null ? "Unavailable" : `${value.toLocaleString()} ${unit}`;
}

function formatBytes(value) {
  if (value < 1024) return `${value.toLocaleString()} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(2)} GiB`;
}

function trendText(trend) {
  if (trend === null) return "Unavailable";
  if (trend.recentBytes === null || trend.previousBytes === null) {
    return `${measurement(trend.recentCount, "records")} in the latest ${trend.windowDays}d; ${measurement(trend.previousCount, "records")} in the previous ${trend.windowDays}d. ${trend.detail}`;
  }
  return `${trend.recentBytes.toLocaleString()} B in the latest ${trend.windowDays}d; ${trend.previousBytes.toLocaleString()} B in the previous ${trend.windowDays}d`;
}

function isUsageResponse(value) {
  if (value === null || typeof value !== "object" || value.status !== "ok") return false;
  const data = value.data;
  return (
    data !== null &&
    typeof data === "object" &&
    Array.isArray(data.stores) &&
    Array.isArray(data.largestConsumers) &&
    data.approximateCost !== null &&
    typeof data.approximateCost === "object" &&
    typeof data.approximateCost.label === "string" &&
    typeof data.approximateCost.amountUsd === "number" &&
    Array.isArray(data.approximateCost.assumptions)
  );
}
