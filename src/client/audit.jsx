import { StatusWord } from "@m7kni/ui";
import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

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
    <section
      aria-labelledby="audit-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="audit"
      data-v2-list="audit"
    >
      <header className="grid min-w-0 gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Administration
        </p>
        <h1 className="text-lg font-semibold text-ink" id="audit-heading">
          Audit log
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          This append-only view records authenticated API mutations. Retention cleanup is the only
          deletion path and is not available through the application API.
        </p>
      </header>
      <AuditFilters onApply={(next) => setFilters({ ...DEFAULT_FILTERS, ...next })} />
      {state.loading ? <RouteLoadingState label="Loading audit events" /> : null}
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
      className="grid min-w-0 items-end gap-3 border-y border-border bg-surface px-6 py-4 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_10rem_minmax(0,1fr)_8rem_auto]"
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
      <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="audit-actor">
        Actor identity key
        <input
          className={filterControlClass}
          id="audit-actor"
          name="actor"
          type="search"
          maxLength={512}
        />
      </label>
      <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="audit-method">
        Method
        <select className={filterControlClass} id="audit-method" name="method" defaultValue="">
          <option value="">Any method</option>
          {["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].map((method) => (
            <option key={method} value={method}>
              {method}
            </option>
          ))}
        </select>
      </label>
      <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="audit-route">
        Route template
        <input
          className={filterControlClass}
          id="audit-route"
          name="routePath"
          type="search"
          maxLength={512}
        />
      </label>
      <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="audit-outcome">
        Response status
        <input
          className={filterControlClass}
          id="audit-outcome"
          name="outcome"
          type="number"
          min="100"
          max="599"
        />
      </label>
      <Button type="submit">Apply filters</Button>
    </form>
  );
}

export function AuditLogView({ events }) {
  if (events.length === 0) {
    return (
      <section className="border-l-2 border-border-strong bg-surface px-6 py-4" role="status">
        <h2 className="text-sm font-semibold text-ink">No audit events match these filters</h2>
        <div className="mt-1 text-sm text-ink-soft">
          Try changing the filters to see other authenticated mutations.
        </div>
      </section>
    );
  }
  return (
    <div
      aria-label="Scrollable audit table"
      className="w-full max-w-full overflow-x-auto"
      role="region"
      tabIndex={0}
    >
      <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
        <caption className="sr-only">Newest authenticated mutations</caption>
        <thead className="text-left text-xs text-ink-muted">
          <tr className="border-b border-border">
            <th className={tableHeadFirstClass} scope="col">
              Time
            </th>
            <th className={tableHeadClass} scope="col">
              Actor
            </th>
            <th className={tableHeadClass} scope="col">
              Action
            </th>
            <th className={tableHeadClass} scope="col">
              Target
            </th>
            <th className={tableHeadLastClass} scope="col">
              Outcome
            </th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => (
            <tr className="border-b border-border last:border-0 hover:bg-hover" key={event.id}>
              <td className={tableCellFirstClass}>
                <Timestamp className="font-mono text-xs text-ink-muted" value={event.at} />
              </td>
              <td className={`${tableCellClass} font-mono text-xs`}>{event.actor}</td>
              <td className={`${tableCellClass} text-ink-soft`}>{event.method}</td>
              <td className={`${tableCellClass} font-mono text-xs`}>
                <code>{event.routePath}</code>
                {Object.keys(event.pathParams).length === 0 ? null : (
                  <dl className="mt-1 grid gap-1 text-xs text-ink-muted">
                    {Object.entries(event.pathParams).map(([key, value]) => (
                      <div key={key}>
                        <dt className="inline text-ink-faint">{key}: </dt>
                        <dd className="inline">{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </td>
              <td className={tableCellLastClass}>
                <StatusWord
                  data-v2-status-word="audit"
                  note={String(event.outcome)}
                  status={auditOutcomeStatus(event.outcome)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const filterControlClass =
  "h-7 min-w-0 rounded-sm border border-border-strong bg-raised px-2 font-mono text-xs text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableHeadFirstClass = `${tableHeadClass} pl-6`;
const tableHeadLastClass = `${tableHeadClass} pr-6`;
const tableCellClass = "h-9 px-2 text-sm text-ink";
const tableCellFirstClass = `${tableCellClass} pl-6 text-left`;
const tableCellLastClass = `${tableCellClass} pr-6`;

function auditOutcomeStatus(outcome) {
  if (outcome >= 200 && outcome < 300) return "ok";
  if (outcome >= 400) return "fail";
  return "warn";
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
