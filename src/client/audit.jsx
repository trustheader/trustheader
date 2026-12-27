import { StatusWord } from "@m7kni/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { usePagedLoad } from "./surface-shared.jsx";

const DEFAULT_FILTERS = Object.freeze({
  actor: "",
  method: "",
  routePath: "",
  outcome: "",
  limit: 50,
});

export async function loadAuditEvents(
  filters = DEFAULT_FILTERS,
  request = defaultFetch,
  cursor = null,
  options = {},
) {
  const query = new URLSearchParams();
  for (const key of ["actor", "method", "routePath", "outcome"]) {
    const value = String(filters[key] ?? "").trim();
    if (value !== "") query.set(key, value);
  }
  query.set("limit", String(filters.limit ?? 50));
  if (cursor !== null) query.set("cursor", String(cursor));
  const init = options.signal === undefined ? undefined : { signal: options.signal };
  const path = `/api/v1/audit?${query.toString()}`;
  const response = init === undefined ? await request(path) : await request(path, init);
  if (!response.ok) throw new Error("Audit events are unavailable.");
  const body = await response.json();
  if (body?.status !== "ok" || !isAuditPage(body.data)) {
    throw new Error("Audit events are invalid.");
  }
  return body.data;
}

function mergeAuditEvents(existing, incoming) {
  const byId = new Map(existing.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()];
}

export default function AuditPage({ request = defaultFetch }) {
  const announce = useStatusAnnouncement();
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const pendingAction = useRef(
    /** @type {{ kind: "filter" | "loadMore", previousCount: number } | null} */ (null),
  );
  const sawLoadingMore = useRef(false);
  const state = usePagedLoad(
    useCallback(
      async (cursor, signal) => {
        const { events, nextCursor } = await loadAuditEvents(filters, request, cursor, { signal });
        return { items: events, nextCursor };
      },
      [filters, request],
    ),
    mergeAuditEvents,
  );

  useEffect(() => {
    const pending = pendingAction.current;
    if (pending === null) return;
    if (state.status === "error") {
      pendingAction.current = null;
      sawLoadingMore.current = false;
      return;
    }
    if (pending.kind === "filter") {
      if (state.status !== "ready" || state.loadingMore) return;
      pendingAction.current = null;
      const count = state.data.items.length;
      if (count === 0 && state.data.nextCursor === null) {
        announce("No audit events match these filters.");
      } else if (count === 0) {
        announce("0 audit events shown. Older events are available.");
      } else {
        announce(
          `${count} ${count === 1 ? "audit event" : "audit events"} shown.${
            state.data.nextCursor === null ? "" : " Older events are available."
          }`,
        );
      }
      return;
    }
    if (state.loadingMore) {
      sawLoadingMore.current = true;
      return;
    }
    if (state.loadMoreError !== null) {
      pendingAction.current = null;
      sawLoadingMore.current = false;
      return;
    }
    if (sawLoadingMore.current && state.status === "ready") {
      pendingAction.current = null;
      sawLoadingMore.current = false;
      const total = state.data.items.length;
      const added = Math.max(0, total - pending.previousCount);
      if (total === 0 && state.data.nextCursor === null) {
        announce("No audit events match these filters.");
      } else if (added > 0) {
        announce(
          `${added} older ${added === 1 ? "audit event" : "audit events"} loaded. ${total} total shown.${
            state.data.nextCursor === null ? " End of audit log." : ""
          }`,
        );
      } else {
        announce(
          state.data.nextCursor === null
            ? `No more older audit events. ${total} shown.`
            : `Older audit events loaded. ${total} shown.`,
        );
      }
    }
  }, [announce, state.data, state.loadMoreError, state.loadingMore, state.status]);

  function loadMore() {
    if (state.status !== "ready" || state.loadingMore || state.data.nextCursor === null) return;
    sawLoadingMore.current = false;
    pendingAction.current = { kind: "loadMore", previousCount: state.data.items.length };
    state.loadMore();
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
      <AuditFilters
        onApply={(next) => {
          sawLoadingMore.current = false;
          pendingAction.current = { kind: "filter", previousCount: 0 };
          setFilters({ ...DEFAULT_FILTERS, ...next });
        }}
      />
      {state.status === "loading" ? <RouteLoadingState label="Loading audit events" /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Audit events could not load"
          action={<Button onClick={state.retry}>Try again</Button>}
        >
          {state.detail}
        </ErrorState>
      ) : null}
      {state.status === "ready" ? (
        <AuditLogView
          events={state.data.items}
          hasMore={state.data.nextCursor !== null}
          loadingMore={state.loadingMore}
          loadMoreError={state.loadMoreError ?? ""}
          onLoadMore={loadMore}
        />
      ) : null}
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

export function AuditLogView({
  events,
  hasMore = false,
  loadingMore = false,
  loadMoreError = "",
  onLoadMore = () => undefined,
}) {
  if (events.length === 0 && !hasMore) {
    return (
      <section className={calloutClass()}>
        <h2 className="text-sm font-semibold text-ink">No audit events match these filters</h2>
        <div className="mt-1 text-sm text-ink-soft">
          Try changing the filters to see other authenticated mutations.
        </div>
      </section>
    );
  }
  return (
    <div className="grid gap-3">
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
                          <dt className="inline text-ink-muted">{key}: </dt>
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
      {loadMoreError === "" ? null : (
        <p className="px-6 text-sm text-fail" role="alert">
          {loadMoreError}
        </p>
      )}
      {hasMore ? (
        <div className="px-6">
          <Button disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? "Loading older events" : "Load older events"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const filterControlClass =
  "h-7 min-w-0 rounded-sm border border-strong bg-raised px-2 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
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
