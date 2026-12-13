import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export async function loadRetention(request = defaultFetch) {
  const response = await request("/api/v1/retention");
  if (!response.ok) throw new Error("Retention data is unavailable.");
  const body = await response.json();
  if (!isRetentionResponse(body)) throw new Error("Retention data is invalid.");
  return body.data;
}

export default function RetentionPage({ request = defaultFetch }) {
  const [state, setState] = useState({
    retention: null,
    error: "",
    loading: true,
  });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let active = true;
    setState({ retention: null, error: "", loading: true });
    void loadRetention(request).then(
      (retention) => {
        if (active) setState({ retention, error: "", loading: false });
      },
      (error) => {
        if (active) {
          setState({
            retention: null,
            error: error instanceof Error ? error.message : "Retention data is unavailable.",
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
        data-screen="retention"
        data-v2-list="retention"
      >
        <RouteLoadingState label="Loading retention policy" />
      </section>
    );
  }
  if (state.error) {
    return (
      <section
        className="grid min-w-0 gap-6 text-ink"
        data-screen="retention"
        data-v2-list="retention"
      >
        <ErrorState
          title="Retention data could not load"
          action={
            <Button
              aria-label="Try again to load retention data"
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
  return <RetentionView retention={state.retention} />;
}

export function RetentionView({ retention }) {
  return (
    <section
      aria-labelledby="retention-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="retention"
      data-v2-list="retention"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Administration
        </p>
        <h1 className="text-lg font-semibold text-ink" id="retention-heading">
          Retention
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          This page is read-only. Change <code>RAW_ARCHIVE_RETENTION_DAYS</code> in the Worker
          configuration to change the aggregate and SMTP TLS raw-archive window.
        </p>
      </header>

      <section
        className="border border-border bg-surface px-6 py-5"
        aria-labelledby="retention-policy-heading"
      >
        <h2 className="text-md font-semibold text-ink" id="retention-policy-heading">
          Effective raw-archive policy
        </h2>
        <p className="mt-1 text-sm text-ink-soft" data-retention-mode={retention.mode}>
          <strong className="font-semibold text-ink">{policyLabel(retention)}</strong>.
        </p>
        {retention.mode === "keep-forever" ? (
          <p className="mt-3 text-sm text-ink-soft">
            No deletion window is configured, so scheduled raw-archive reclamation is disabled.
          </p>
        ) : (
          <p className="mt-3 text-sm text-ink-soft">
            Objects strictly older than {retention.retentionDays.toLocaleString()} days are eligible
            for the next bounded maintenance runs.
          </p>
        )}
      </section>

      <div
        aria-label="Scrollable raw archive reclaim preview"
        className="w-full max-w-full overflow-x-auto"
        role="region"
        tabIndex={0}
      >
        <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
          <caption className="sr-only">Raw archive reclaim preview</caption>
          <thead className="text-left text-xs font-medium text-ink-muted uppercase">
            <tr className="border-b border-border">
              <th className="px-5 py-3.5 text-left" scope="col">
                Store
              </th>
              <th className="px-5 py-3.5 text-left" scope="col">
                Effective window
              </th>
              <th className="px-5 py-3.5 text-left" scope="col">
                Eligible objects
              </th>
              <th className="px-5 py-3.5 text-left" scope="col">
                Measured bytes
              </th>
            </tr>
          </thead>
          <tbody>
            {retention.stores.map((store) => (
              <tr className="border-b border-border last:border-0 hover:bg-hover" key={store.store}>
                <th className="px-5 py-3.5 text-left font-semibold text-ink" scope="row">
                  {store.label}
                </th>
                <td className="px-5 py-3.5">
                  {store.effectiveRetentionDays === null
                    ? "Keep forever"
                    : `${store.effectiveRetentionDays.toLocaleString()} days`}
                </td>
                <td className="px-5 py-3.5">{plural(store.reclaimableObjects, "object")}</td>
                <td className="px-5 py-3.5">{reclaimableBytes(store)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {retention.stores
        .filter((store) => store.unmeasuredObjects > 0)
        .map((store) => (
          <p className="text-sm text-ink-soft" key={`${store.store}-unmeasured`} role="note">
            {store.label}: {plural(store.unmeasuredObjects, "object")}{" "}
            {store.unmeasuredObjects === 1 ? "has" : "have"} no stored size measurement.
          </p>
        ))}
      <p className="text-sm text-ink-soft" role="note">
        Failure-report payloads remain governed by the stricter failure-report privacy schedule and
        are never included in this preview.
      </p>
    </section>
  );
}

function policyLabel(retention) {
  return retention.mode === "keep-forever"
    ? "Keep forever"
    : `${retention.retentionDays.toLocaleString()} days`;
}

function reclaimableBytes(store) {
  const value = formatBytes(store.measuredReclaimableBytes);
  return store.unmeasuredObjects > 0 ? `At least ${value}` : value;
}

function formatBytes(value) {
  if (value < 1024) return `${value.toLocaleString()} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(2)} GiB`;
}

function plural(value, noun) {
  return `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
}

function isRetentionResponse(value) {
  if (value === null || typeof value !== "object" || value.status !== "ok") return false;
  const data = value.data;
  return (
    data !== null &&
    typeof data === "object" &&
    ((data.mode === "keep-forever" && data.retentionDays === null) ||
      (data.mode === "window" &&
        Number.isSafeInteger(data.retentionDays) &&
        data.retentionDays > 0)) &&
    typeof data.measuredAt === "string" &&
    Array.isArray(data.stores) &&
    data.stores.every(isStore)
  );
}

function isStore(store) {
  return (
    store !== null &&
    typeof store === "object" &&
    (store.store === "dmarc-aggregate" || store.store === "tlsrpt") &&
    typeof store.label === "string" &&
    (store.effectiveRetentionDays === null ||
      (Number.isSafeInteger(store.effectiveRetentionDays) && store.effectiveRetentionDays > 0)) &&
    Number.isSafeInteger(store.reclaimableObjects) &&
    store.reclaimableObjects >= 0 &&
    Number.isSafeInteger(store.measuredReclaimableBytes) &&
    store.measuredReclaimableBytes >= 0 &&
    Number.isSafeInteger(store.unmeasuredObjects) &&
    store.unmeasuredObjects >= 0 &&
    (store.oldestReclaimableAt === null || typeof store.oldestReclaimableAt === "string")
  );
}
