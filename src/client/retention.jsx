import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState } from "./design-system.jsx";

export async function loadRetention(request = defaultFetch) {
  const response = await request("/api/v1/retention");
  if (!response.ok) throw new Error("Retention data is unavailable.");
  const body = await response.json();
  if (!isRetentionResponse(body)) throw new Error("Retention data is invalid.");
  return body.data;
}

export default function RetentionPage({ request = defaultFetch }) {
  const [state, setState] = useState({ retention: null, error: "", loading: true });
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

  if (state.loading) return <p role="status">Loading retention policy…</p>;
  if (state.error) {
    return (
      <ErrorState
        title="Retention data could not load"
        action={
          <Button
            aria-label="Retry loading retention data"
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
  return <RetentionView retention={state.retention} />;
}

export function RetentionView({ retention }) {
  return (
    <section aria-label="Retention" data-screen="retention">
      <h1>Retention</h1>
      <p>
        This page is read-only. Change <code>RAW_ARCHIVE_RETENTION_DAYS</code> in the Worker
        configuration to change the aggregate and SMTP TLS raw-archive window.
      </p>
      <p data-retention-mode={retention.mode}>
        Effective raw-archive policy: <strong>{policyLabel(retention)}</strong>.
      </p>
      {retention.mode === "keep-forever" ? (
        <p>No deletion window is configured, so scheduled raw-archive reclamation is disabled.</p>
      ) : (
        <p>
          Objects strictly older than {retention.retentionDays.toLocaleString()} days are eligible
          for the next bounded maintenance runs.
        </p>
      )}
      <table>
        <caption>Raw archive reclaim preview</caption>
        <thead>
          <tr>
            <th scope="col">Store</th>
            <th scope="col">Effective window</th>
            <th scope="col">Eligible objects</th>
            <th scope="col">Measured bytes</th>
          </tr>
        </thead>
        <tbody>
          {retention.stores.map((store) => (
            <tr key={store.store}>
              <th scope="row">{store.label}</th>
              <td>
                {store.effectiveRetentionDays === null
                  ? "Keep forever"
                  : `${store.effectiveRetentionDays.toLocaleString()} days`}
              </td>
              <td>{plural(store.reclaimableObjects, "object")}</td>
              <td>{reclaimableBytes(store)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {retention.stores
        .filter((store) => store.unmeasuredObjects > 0)
        .map((store) => (
          <p key={`${store.store}-unmeasured`} role="note">
            {store.label}: {plural(store.unmeasuredObjects, "object")}{" "}
            {store.unmeasuredObjects === 1 ? "has" : "have"} no stored size measurement.
          </p>
        ))}
      <p role="note">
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
