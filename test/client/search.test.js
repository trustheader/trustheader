import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { loadSearch, SearchView } from "../../src/client/search.jsx";

const groups = [
  {
    kind: "domains",
    label: "Monitored domains",
    results: [
      { label: "example.invalid", detail: "Monitored domain", href: "/domains/example.invalid" },
    ],
  },
  { kind: "sources", label: "Source addresses", results: [] },
  { kind: "selectors", label: "DKIM selectors", results: [] },
  { kind: "reporters", label: "Reporters", results: [] },
  { kind: "reports", label: "Report IDs", results: [] },
];

describe("global search client", () => {
  it("renders the GET form and grouped owning-surface links without a stub", () => {
    const markup = renderToStaticMarkup(
      createElement(SearchView, {
        query: "example",
        result: { query: "example", groups, totalResults: 1, truncated: false },
      }),
    );
    expect(markup).toContain('data-screen="search"');
    expect(markup).toContain('action="/search"');
    expect(markup).toContain('name="q"');
    expect(markup).toContain('href="/domains/example.invalid"');
    expect(markup).not.toContain("data-wave24-stub");
  });

  it("names the query and all searched entity types when no result exists", () => {
    const emptyGroups = groups.map((group) => ({ ...group, results: [] }));
    const markup = renderToStaticMarkup(
      createElement(SearchView, {
        query: "absent-query",
        result: { query: "absent-query", groups: emptyGroups, totalResults: 0, truncated: false },
      }),
    );
    for (const text of [
      "absent-query",
      "monitored domains",
      "source addresses",
      "DKIM selectors",
      "reporters",
      "report IDs",
    ])
      expect(markup).toContain(text);
  });

  it("rejects malformed responses and non-local result links", async () => {
    const malformed = vi.fn(async () =>
      success({
        query: "needle",
        groups: [
          {
            ...groups[0],
            results: [{ label: "bad", detail: "bad", href: "https://outside.invalid" }],
          },
        ],
        totalResults: 1,
        truncated: false,
      }),
    );
    await expect(loadSearch("needle", malformed)).rejects.toThrow("invalid");
  });
});

function success(data) {
  return new Response(JSON.stringify({ apiVersion: "v1", status: "ok", data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
