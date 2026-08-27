import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, LoadingState } from "./design-system.jsx";

const DEFAULT_FILTERS = Object.freeze({
  actor: "",
  method: "",
  routePath: "",
  outcome: "",
  limit: 50,
});

export async function loadAuditEvents(filters = DEFAULT_FILTERS, request = defaultFetch) {
  const query = new URLSearchParams();
  for (const key of ["actor", "method", "routePath", "outcome"]) {
    const value = String(filters[key] ?? "").trim();
    if (value !== "") query.set(key, value);
  }
  query.set("limit", String(filters.limit ?? 50));
  const response = await request(`/api/v1/audit?${query.toString()}`);
  if (!response.ok) throw new Error("Audit events are unavailable.");
  const body = await response.json();
  if (body?.status !== "ok" || !isAuditPage(body.data)) {
    throw new Error("Audit events are invalid.");
  }
  return body.data;
}

export default function AuditPage({ request = defaultFetch }) {
  const [reloadToken, setReloadToken] = useState(0);
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [state, setState] = useState({ events: [], error: "", loading: true });
  useEffect(() => {
    let active = true;
    setState((current) => ({ ...current, error: "", loading: true }));
    void loadAuditEvents(filters, request).then(
      ({ events }) => {
        if (active) setState({ events, error: "", loading: false });
      },
      (error) => {
        if (active) {
          setState({
            events: [],
            error: error instanceof Error ? error.message : "Audit events are unavailable.",
            loading: false,
          });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [filters, request, reloadToken]);

  function retry() {
    setState((current) => ({ ...current, error: "", loading: true }));
    setReloadToken((current) => current + 1);
  }

  return (
    <section aria-labelledby="audit-heading">
      <h1 id="audit-heading">Audit log</h1>
      <p>
        This append-only view records authenticated API mutations. Retention cleanup is the only
        deletion path and is not available through the application API.
      </p>
      <AuditFilters onApply={(next) => setFilters({ ...DEFAULT_FILTERS, ...next })} />
      {state.loading ? <LoadingState label="Loading audit events" /> : null}
      {state.error ? (
        <ErrorState
          title="Audit events could not load"
          action={<Button onClick={retry}>Try again</Button>}
        >
          {state.error}
        </ErrorState>
      ) : null}
      {!state.loading && !state.error ? <AuditLogView events={state.events} /> : null}
    </section>
  );
}

function AuditFilters({ onApply }) {
  return (
    <form
      aria-label="Audit filters"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        onApply({
          actor: String(data.get("actor") ?? ""),
          method: String(data.get("method") ?? ""),
          routePath: String(data.get("routePath") ?? ""),
          outcome: String(data.get("outcome") ?? ""),
        });
      }}
    >
      <label htmlFor="audit-actor">Actor identity key</label>
      <input id="audit-actor" name="actor" type="search" maxLength={512} />
      <label htmlFor="audit-method">Method</label>
      <select id="audit-method" name="method" defaultValue="">
        <option value="">Any method</option>
        {["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].map((method) => (
          <option key={method} value={method}>
            {method}
          </option>
        ))}
      </select>
      <label htmlFor="audit-route">Route template</label>
      <input id="audit-route" name="routePath" type="search" maxLength={512} />
      <label htmlFor="audit-outcome">Response status</label>
      <input id="audit-outcome" name="outcome" type="number" min="100" max="599" />
      <Button type="submit">Apply filters</Button>
    </form>
  );
}

export function AuditLogView({ events }) {
  if (events.length === 0) {
    return (
      <EmptyState title="No audit events match these filters">
        Try changing the filters to see other authenticated mutations.
      </EmptyState>
    );
  }
  return (
    <table>
      <caption>Newest authenticated mutations</caption>
      <thead>
        <tr>
          <th scope="col">Time</th>
          <th scope="col">Actor</th>
          <th scope="col">Action</th>
          <th scope="col">Target</th>
          <th scope="col">Outcome</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => (
          <tr key={event.id}>
            <td>
              <time dateTime={event.at}>{event.at}</time>
            </td>
            <td>{event.actor}</td>
            <td>{event.method}</td>
            <td>
              <code>{event.routePath}</code>
              {Object.keys(event.pathParams).length === 0 ? null : (
                <dl>
                  {Object.entries(event.pathParams).map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </td>
            <td>{event.outcome}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function isAuditPage(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Array.isArray(value.events) &&
    value.events.every(isAuditEvent) &&
    (value.nextCursor === null || Number.isSafeInteger(value.nextCursor))
  );
}

function isAuditEvent(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isSafeInteger(value.id) &&
    typeof value.actor === "string" &&
    typeof value.method === "string" &&
    typeof value.routePath === "string" &&
    value.pathParams !== null &&
    typeof value.pathParams === "object" &&
    !Array.isArray(value.pathParams) &&
    Object.values(value.pathParams).every((item) => typeof item === "string") &&
    Number.isSafeInteger(value.outcome) &&
    typeof value.at === "string"
  );
}
