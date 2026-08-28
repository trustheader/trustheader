import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState } from "./design-system.jsx";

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

  if (state.loading) return <p role="status">Loading storage and usage…</p>;
  if (state.error) {
    return (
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
    );
  }
  return <UsageView usage={state.usage} />;
}

export function UsageView({ usage }) {
  return (
    <section aria-label="Storage and usage" data-screen="usage">
      <h1>Storage and usage</h1>
      <p>
        Measurements are taken when this page loads. Missing figures stay unavailable; they are
        never replaced with zero.
      </p>
      <table>
        <caption>Measured storage by bound service</caption>
        <thead>
          <tr>
            <th scope="col">Store</th>
            <th scope="col">Count</th>
            <th scope="col">Bytes</th>
            <th scope="col">Retained-object trend</th>
          </tr>
        </thead>
        <tbody>
          {usage.stores.map((store) => (
            <tr key={store.store}>
              <th scope="row">{store.label}</th>
              <td>{measurement(store.count, "items")}</td>
              <td>{store.bytes === null ? "Unavailable" : formatBytes(store.bytes)}</td>
              <td>{trendText(store.trend)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {usage.stores
        .filter((store) => store.unavailable !== null)
        .map((store) => (
          <p key={`${store.store}-unavailable`} role="note">
            {store.label}: {store.unavailable}
          </p>
        ))}
      <section aria-label="Largest monitored-domain consumers">
        <h2>Largest monitored-domain consumers</h2>
        <p>
          These are measured D1 report-record counts. Raw archive objects and KV keys do not carry a
          monitored-domain identity, so this page does not infer an allocation for them.
        </p>
        {usage.largestConsumers.length === 0 ? (
          <p>No monitored-domain report records were measured.</p>
        ) : (
          <ol>
            {usage.largestConsumers.map((consumer) => (
              <li key={`${consumer.store}-${consumer.policyDomain}`}>
                <code>{consumer.policyDomain}</code>:{" "}
                {measurement(consumer.count, "report records")}
              </li>
            ))}
          </ol>
        )}
      </section>
      <section aria-label="Approximate cost">
        <h2>{usage.approximateCost.label}</h2>
        <p>${usage.approximateCost.amountUsd.toFixed(2)} USD per month</p>
        <p>This is an approximation, not a bill.</p>
        <ul>
          {usage.approximateCost.assumptions.map((assumption) => (
            <li key={assumption}>{assumption}</li>
          ))}
        </ul>
      </section>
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
