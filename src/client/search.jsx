import { navigate } from "./routes.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, calloutClass } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { requestData, SurfaceError, useLoad } from "./surface-shared.jsx";

const groupDefinitions = Object.freeze([
  ["domains", "Monitored domains"],
  ["sources", "Source addresses"],
  ["selectors", "DKIM selectors"],
  ["reporters", "Reporters"],
  ["reports", "Report IDs"],
]);
const SEARCH_RESULT_LIMIT = 8;
const truncatedNotice = "Results are limited. Refine the search to see a narrower set.";

export async function loadSearch(query, request = defaultFetch, signal = undefined) {
  const normalized = query.trim();
  if (normalized === "" || normalized.length > 128) throw new Error("The search query is invalid.");
  return requestData(`/api/v1/search?q=${encodeURIComponent(normalized)}`, {
    request,
    signal,
    validate: (data) => isSearchResponse(data, normalized),
    fallbackError: "The search response was invalid.",
  });
}

export default function SearchPage({ search = "", request = defaultFetch }) {
  const query = queryFromSearch(search);
  const announce = useStatusAnnouncement();
  const { status, data, detail, retry } = useLoad(
    useMemo(
      () => (query === null ? null : (signal) => loadSearch(query, request, signal)),
      [query, request],
    ),
  );
  useEffect(() => {
    if (status === "loading") announce("Searching…");
    if (status === "ready") {
      const { totalResults, truncated } = data;
      const count = `${totalResults} search ${totalResults === 1 ? "result" : "results"}.`;
      announce(truncated ? `${count} ${truncatedNotice}` : count);
    }
  }, [announce, data, status]);
  return (
    <SearchView
      onRetry={retry}
      query={query ?? ""}
      result={data}
      state={{ status, message: detail }}
    />
  );
}

export function SearchView({
  query = "",
  state = /** @type {{status:string,message?:string}} */ ({ status: "ready" }),
  result = null,
  onRetry,
}) {
  const [draft, setDraft] = useState(() => query || readSearchDraft());
  const previousQuery = useRef(query);
  const focusQuery = useCallback((input) => input?.focus(), []);
  useEffect(() => {
    if (query !== previousQuery.current) {
      previousQuery.current = query;
      setDraft(query);
      saveSearchDraft(query);
    }
  }, [query]);
  return (
    <section
      aria-labelledby="search-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="search"
      data-v2-list="search"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Tools
        </p>
        <h1 className="text-lg font-semibold text-ink" id="search-heading">
          Search
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Search across the monitored data available to this account.
        </p>
      </header>
      <form
        action="/search"
        onSubmit={(event) => {
          event.preventDefault();
          navigate("/search?q=" + encodeURIComponent(draft));
        }}
        aria-label="Search monitored data"
        className="grid min-w-0 items-end gap-3 border-y border-border bg-surface px-6 py-2 sm:grid-cols-[minmax(0,1fr)_auto]"
        method="get"
      >
        <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="global-search-query">
          Domain, source address or CIDR, DKIM selector, reporter, or report ID
          <input
            className={filterControlClass}
            id="global-search-query"
            maxLength={128}
            name="q"
            required
            type="search"
            ref={focusQuery}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              saveSearchDraft(event.target.value);
            }}
          />
        </label>
        <Button type="submit">Search</Button>
      </form>
      {state.status === "loading" ? (
        <p className={calloutClass({ className: "text-sm text-ink-soft" })}>Searching…</p>
      ) : null}
      {state.status === "error" ? (
        <SurfaceError detail={state.message} onRetry={onRetry} title="Search is unavailable" />
      ) : null}
      {result?.totalResults === 0 ? (
        <section aria-label="No search results" className={calloutClass()}>
          <h2 className="text-sm font-semibold text-ink">No results for “{result.query}”</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Searched monitored domains, source addresses, DKIM selectors, reporters, and report IDs.
          </p>
        </section>
      ) : null}
      {result?.totalResults > 0 ? (
        <div
          aria-label={`Results for ${result.query}`}
          className="grid min-w-0 gap-6"
          data-search-results
        >
          {result.groups.map((group) => (
            <SearchGroup key={group.kind} group={group} />
          ))}
          {result.truncated ? (
            <p className={calloutClass({ className: "text-sm text-ink-soft" })}>
              {truncatedNotice}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function SearchGroup({ group }) {
  const headingId = `search-${group.kind}-heading`;
  const results = group.results.slice(0, SEARCH_RESULT_LIMIT);
  return (
    <section aria-labelledby={headingId} className="grid min-w-0" data-search-group={group.kind}>
      <header className="border-y border-border bg-surface px-6 py-3">
        <h2 className="text-md font-semibold text-ink" id={headingId}>
          {group.label}
        </h2>
      </header>
      {results.length === 0 ? (
        <p className="border-b border-border bg-surface px-6 py-4 text-sm text-ink-soft">
          No matches.
        </p>
      ) : (
        <div
          aria-label={`Scrollable ${group.label.toLowerCase()} search results`}
          className={tableRegionClass}
          data-search-results-region
          role="region"
          tabIndex={0}
        >
          <table className="w-full min-w-[32rem] border-collapse text-sm text-ink-soft">
            <caption className="sr-only">{group.label} search results</caption>
            <thead className="text-left text-xs text-ink-muted">
              <tr className="border-b border-border">
                <th className={`${tableHeadClass} pl-6`} scope="col">
                  Result
                </th>
                <th className={`${tableHeadClass} pr-6`} scope="col">
                  Context
                </th>
              </tr>
            </thead>
            <tbody>
              {results.map((item) => (
                <tr
                  className="border-b border-border last:border-0 hover:bg-hover"
                  key={`${group.kind}:${item.href}:${item.label}`}
                >
                  <th className={`${tableCellClass} pl-6 text-left`} scope="row">
                    <a
                      className="break-all font-mono text-sm font-medium text-ink underline decoration-border underline-offset-4 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                      href={item.href}
                    >
                      {item.label}
                    </a>
                  </th>
                  <td className={`${tableCellClass} pr-6 text-ink-muted`}>{item.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const SEARCH_DRAFT_KEY = "trustheader-search-draft";
function readSearchDraft() {
  try {
    return globalThis.sessionStorage?.getItem(SEARCH_DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}
function saveSearchDraft(value) {
  try {
    globalThis.sessionStorage?.setItem(SEARCH_DRAFT_KEY, value);
  } catch {
    // A blocked browser store must not prevent typing or searching.
  }
}

function queryFromSearch(search) {
  const parameters = new globalThis.URLSearchParams(search);
  if ([...parameters.keys()].some((key) => key !== "q")) return null;
  const values = parameters.getAll("q");
  if (values.length !== 1) return null;
  const query = values[0]?.trim() ?? "";
  return query === "" || query.length > 128 ? null : query;
}

function isSearchResponse(value, query) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.query === query &&
    Number.isSafeInteger(value.totalResults) &&
    value.totalResults >= 0 &&
    typeof value.truncated === "boolean" &&
    Array.isArray(value.groups) &&
    value.groups.length === groupDefinitions.length &&
    value.groups.every((group, index) => {
      const definition = groupDefinitions[index];
      return (
        group !== null &&
        typeof group === "object" &&
        group.kind === definition[0] &&
        group.label === definition[1] &&
        Array.isArray(group.results) &&
        group.results.length <= SEARCH_RESULT_LIMIT &&
        group.results.every(
          (item) =>
            item !== null &&
            typeof item === "object" &&
            typeof item.label === "string" &&
            item.label !== "" &&
            typeof item.detail === "string" &&
            typeof item.href === "string" &&
            item.href.startsWith("/") &&
            !item.href.startsWith("//"),
        )
      );
    }) &&
    value.totalResults === value.groups.reduce((total, group) => total + group.results.length, 0)
  );
}

const filterControlClass =
  "h-7 min-w-0 rounded-sm border border-strong bg-raised px-2 font-mono text-xs text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
const tableRegionClass =
  "w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50";
const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableCellClass = "h-9 px-2 text-sm text-ink";
