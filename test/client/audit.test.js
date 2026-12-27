import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import AuditPage, { AuditLogView, loadAuditEvents } from "../../src/client/audit.jsx";

describe("audit log client", () => {
  it("loads the exact bounded filters", async () => {
    const request = vi.fn(async () =>
      Response.json({ status: "ok", data: { events: [], nextCursor: null } }),
    );

    await loadAuditEvents(
      { actor: "operator-key", method: "PATCH", routePath: "", outcome: "", limit: 50 },
      request,
    );

    expect(request).toHaveBeenCalledWith("/api/v1/audit?actor=operator-key&method=PATCH&limit=50");
  });

  it("loads the next page with the opaque cursor and unchanged filters", async () => {
    const request = vi.fn(async () =>
      Response.json({ status: "ok", data: { events: [], nextCursor: null } }),
    );

    await loadAuditEvents(
      { actor: "operator-key", method: "PATCH", routePath: "", outcome: "", limit: 50 },
      request,
      901,
      { signal: new AbortController().signal },
    );

    expect(request).toHaveBeenCalledWith(
      "/api/v1/audit?actor=operator-key&method=PATCH&limit=50&cursor=901",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("renders a filterable, non-stub append-only view", () => {
    const markup = renderToStaticMarkup(
      createElement(AuditLogView, {
        events: [
          {
            id: 1,
            actor: "operator-key",
            method: "PATCH",
            routePath: "/api/v1/domains/:domain",
            pathParams: { domain: "example.invalid" },
            outcome: 200,
            at: "2026-08-24T22:00:00.000Z",
          },
        ],
      }),
    );

    expect(renderToStaticMarkup(createElement(AuditPage, { request: vi.fn() }))).not.toContain(
      "data-wave24-stub",
    );
    expect(markup).toContain("operator-key");
    expect(markup).toContain("/api/v1/domains/:domain");
    expect(markup).toContain("example.invalid");
  });
  it("renders an explicit empty state and associates the page heading", () => {
    const markup = renderToStaticMarkup(createElement(AuditLogView, { events: [] }));
    const page = renderToStaticMarkup(createElement(AuditPage, { request: vi.fn() }));
    expect(markup).not.toContain('role="status"');
    expect(markup).toContain("No audit events match these filters");
    expect(page).toContain('aria-labelledby="audit-heading"');
    expect(page).toContain('id="audit-heading"');
  });

  it("renders a load-more control without replacing the populated table on page failure", () => {
    const markup = renderToStaticMarkup(
      createElement(AuditLogView, {
        events: [auditEvent(51)],
        hasMore: true,
        loadingMore: false,
        loadMoreError: "Older audit events could not load.",
        onLoadMore: () => undefined,
      }),
    );

    expect(markup).toContain("operator-key");
    expect(markup).toContain("Load older events");
    expect(markup).toContain("Older audit events could not load.");
  });

  it("keeps pagination reachable when a page is empty but has a next cursor", () => {
    const markup = renderToStaticMarkup(
      createElement(AuditLogView, {
        events: [],
        hasMore: true,
        onLoadMore: () => undefined,
      }),
    );

    expect(markup).toContain("Load older events");
    expect(markup).not.toContain("No audit events match these filters");
  });
});

function auditEvent(id) {
  return {
    id,
    actor: "operator-key",
    method: "PATCH",
    routePath: "/api/v1/domains/:domain",
    pathParams: { domain: "example.invalid" },
    outcome: 200,
    at: "2026-08-24T22:00:00.000Z",
  };
}
