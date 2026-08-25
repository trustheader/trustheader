import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Panel } from "./design-system.jsx";

const groupDefinitions = [
  ["domains", "Monitored domains"],
  ["sources", "Source addresses"],
  ["selectors", "DKIM selectors"],
  ["reporters", "Reporters"],
  ["reports", "Report IDs"],
];

export async function loadSearch(query, request = defaultFetch) {
  const normalized = query.trim();
  if (normalized === "" || normalized.length > 128) throw new Error("The search query is invalid.");
  const response = await request(`/api/v1/search?q=${encodeURIComponent(normalized)}`, {
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || !isSearchResponse(body.data, normalized)) {
    throw new Error(body?.error?.message ?? "The search response was invalid.");
  }
  return body.data;
}

export default function SearchPage({ search = "", request = defaultFetch }) {
  const query = queryFromSearch(search);
  const [state, setState] = useState({ status: query === null ? "idle" : "loading" });
  useEffect(() => {
    if (query === null) {
      setState({ status: "idle" });
      return undefined;
    }
    const controller = new globalThis.AbortController();
    setState({ status: "loading" });
    void loadSearch(query, (input, init) => request(input, { ...init, signal: controller.signal }))
      .then((result) => setState({ status: "ready", result }))
      .catch((error) => {
        if (error?.name !== "AbortError") {
          setState({
            status: "error",
            message: error instanceof Error ? error.message : "Search could not be loaded.",
          });
        }
      });
    return () => controller.abort();
  }, [query, request]);
  return <SearchView query={query ?? ""} state={state} result={state.result} />;
}

export function SearchView({ query = "", state = { status: "ready" }, result = null }) {
  return (
    <section aria-label="Search" data-screen="search">
      <h1>Search</h1>
      <Panel as="form" action="/search" method="get" aria-label="Search monitored data">
        <label htmlFor="global-search-query">
          Domain, source address or CIDR, DKIM selector, reporter, or report ID
        </label>
        <input id="global-search-query" name="q" defaultValue={query} required maxLength={128} />
        <button className="button button-primary" type="submit">
          Search
        </button>
      </Panel>
      {state.status === "loading" ? <p role="status">Searching…</p> : null}
      {state.status === "error" ? <p role="alert">{state.message}</p> : null}
      {result?.totalResults === 0 ? (
        <Panel aria-label="No search results">
          <h2>No results for “{result.query}”</h2>
          <p>
            Searched monitored domains, source addresses, DKIM selectors, reporters, and report IDs.
          </p>
        </Panel>
      ) : null}
      {result?.totalResults > 0 ? (
        <div aria-label={`Results for ${result.query}`}>
          {result.groups.map((group) => (
            <section key={group.kind} aria-label={group.label}>
              <h2>{group.label}</h2>
              {group.results.length === 0 ? (
                <p>No matches.</p>
              ) : (
                <ul>
                  {group.results.map((item) => (
                    <li key={`${group.kind}:${item.href}:${item.label}`}>
                      <a href={item.href}>{item.label}</a> <span>{item.detail}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
          {result.truncated ? (
            <p role="status">Results are limited. Refine the search to see a narrower set.</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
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
        group.results.length <= 8 &&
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
