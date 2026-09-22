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
  {
    kind: "sources",
    label: "Source addresses",
    results: [{ label: "192.0.2.7", detail: "Source address", href: "/sources/192.0.2.7" }],
  },
  {
    kind: "selectors",
    label: "DKIM selectors",
    results: [
      {
        label: "selector-2026",
        detail: "example.invalid",
        href: "/domains/example.invalid/dkim-keys",
      },
    ],
  },
  {
    kind: "reporters",
    label: "Reporters",
    results: [
      {
        label: "Example Receiver",
        detail: "example.invalid",
        href: "/reports?policyDomain=example.invalid&reporter=Example%20Receiver",
      },
    ],
  },
  {
    kind: "reports",
    label: "Report IDs",
    results: [
      {
        label: "Report 42",
        detail: "example.invalid",
        href: "/reports?policyDomain=example.invalid",
      },
    ],
  },
];

describe("global search client", () => {
  it("renders the v2 query filter row and five dense result sections", () => {
    const markup = renderToStaticMarkup(
      createElement(SearchView, {
        query: "example",
        result: { query: "example", groups, totalResults: 5, truncated: false },
      }),
    );
    expect(markup).toContain('data-screen="search"');
    expect(markup).toContain('data-v2-list="search"');
    expect(markup).toContain('action="/search"');
    expect(markup).toContain('name="q"');
    expect(markup.match(/data-search-group=/gu)).toHaveLength(5);
    expect(markup.match(/data-search-results-region/gu)).toHaveLength(5);
    for (const group of groups) {
      expect(markup).toContain(`>${group.label}</h2>`);
      for (const item of group.results) {
        expect(markup).toContain(`href="${item.href.replaceAll("&", "&amp;")}"`);
      }
    }
    expect(markup).toContain('scope="col"');
    expect(markup).not.toContain('class="panel');
    expect(markup).not.toContain('role="checkbox"');
    expect(markup).not.toContain("Bulk");
    expect(markup).not.toContain("data-wave24-stub");
  });

  it("keeps the heading and written no-match state for each empty group", () => {
    const partialGroups = groups.map((group, index) =>
      index === 0 ? group : { ...group, results: [] },
    );
    const markup = renderToStaticMarkup(
      createElement(SearchView, {
        query: "example",
        result: { query: "example", groups: partialGroups, totalResults: 1, truncated: false },
      }),
    );

    expect(markup.match(/data-search-group=/gu)).toHaveLength(5);
    expect(markup.match(/No matches\./gu)).toHaveLength(4);
    for (const group of partialGroups) expect(markup).toContain(`>${group.label}</h2>`);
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
    expect(markup).not.toContain("data-search-group");
  });

  it("announces that a capped result needs a narrower query", () => {
    const markup = renderToStaticMarkup(
      createElement(SearchView, {
        query: "example",
        result: { query: "example", groups, totalResults: 5, truncated: true },
      }),
    );
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Results are limited. Refine the search");
  });

  it("renders the shared retry control for an invalid read without changing the empty state", () => {
    const failed = renderToStaticMarkup(
      createElement(SearchView, {
        query: "example",
        state: { status: "error", message: "Synthetic search read failed." },
        onRetry: vi.fn(),
      }),
    );
    const empty = renderToStaticMarkup(
      createElement(SearchView, {
        query: "example",
        result: {
          query: "example",
          groups: groups.map((group) => ({ ...group, results: [] })),
          totalResults: 0,
          truncated: false,
        },
      }),
    );

    expect(failed).toContain('aria-label="Retry loading this view"');
    expect(failed).toContain("Synthetic search read failed.");
    expect(empty).toContain("No results for");
    expect(empty).not.toContain("Retry loading this view");
  });

  it("rejects malformed responses and non-local result links", async () => {
    const malformed = vi.fn(async () =>
      success({
        query: "needle",
        groups: groups.map((group, index) =>
          index === 0
            ? {
                ...group,
                results: [{ label: "bad", detail: "bad", href: "https://outside.invalid" }],
              }
            : { ...group, results: [] },
        ),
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
