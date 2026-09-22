import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import AuditPage, {
  AuditLogView,
  createAuditRequestCoordinator,
  loadAuditEvents,
} from "../../src/client/audit.jsx";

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

  it("ignores a stale next page after filters reset and retains rows after a page failure", async () => {
    const first = deferred();
    const stalePage = deferred();
    const reset = deferred();
    const coordinator = createAuditRequestCoordinator(
      sequentialRequest(first.promise, stalePage.promise, reset.promise),
    );

    const initial = coordinator.reset({ actor: "first", limit: 50 });
    first.resolve(auditResponse([auditEvent(51)], 51));
    await expect(initial).resolves.toMatchObject({
      current: true,
      events: [{ id: 51 }],
      nextCursor: 51,
    });

    const older = coordinator.loadMore();
    const filtered = coordinator.reset({ actor: "second", limit: 50 });
    reset.resolve(auditResponse([auditEvent(3)], null));
    await expect(filtered).resolves.toMatchObject({ current: true, events: [{ id: 3 }] });
    stalePage.resolve(auditResponse([auditEvent(50)], null));
    await expect(older).resolves.toEqual({ current: false });
    expect(coordinator.snapshot()).toMatchObject({ events: [{ id: 3 }], nextCursor: null });

    const staleFailure = deferred();
    const freshAfterFailure = deferred();
    const rejectionCoordinator = createAuditRequestCoordinator(
      sequentialRequest(staleFailure.promise, freshAfterFailure.promise),
    );
    const obsolete = rejectionCoordinator.reset({ actor: "obsolete", limit: 50 });
    const fresh = rejectionCoordinator.reset({ actor: "fresh", limit: 50 });
    freshAfterFailure.resolve(auditResponse([auditEvent(4)], null));
    await expect(fresh).resolves.toMatchObject({ current: true, events: [{ id: 4 }] });
    staleFailure.reject(new Error("obsolete failure"));
    await expect(obsolete).resolves.toEqual({ current: false });
    expect(rejectionCoordinator.snapshot()).toMatchObject({ events: [{ id: 4 }] });

    const failedPage = deferred();
    const retryable = createAuditRequestCoordinator(sequentialRequest(failedPage.promise));
    await retryable.seed({ actor: "first", limit: 50 }, [auditEvent(51)], 51);
    const failure = retryable.loadMore();
    failedPage.reject(new Error("page unavailable"));
    await expect(failure).rejects.toThrow("page unavailable");
    expect(retryable.snapshot()).toMatchObject({ events: [{ id: 51 }], nextCursor: 51 });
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
    expect(markup).toContain('role="status"');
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

function auditResponse(events, nextCursor) {
  return Response.json({ status: "ok", data: { events, nextCursor } });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function sequentialRequest(...responses) {
  let index = 0;
  return () => responses[index++];
}
