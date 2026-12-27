import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SenderOnboardingQueue } from "../../src/client/sender-onboarding.jsx";
import { SourceMutationFeedback } from "../../src/client/source-surface.jsx";
import {
  decideInBulk,
  fetchSourceDecisionHistory,
  SourceInventoryRegion,
  updateSenderOnboarding,
  updateSourceDecision,
  updateSourceDecisions,
} from "../../src/client/sources.jsx";

describe("source decision client", () => {
  it("marks the inventory-first entry point as a named accessible region", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventoryRegion, null, createElement("p", null, "Observed source")),
    );

    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Sender inventory"');
    expect(markup).toContain('data-source-workflow="inventory-first"');
    expect(markup).toContain("Observed source");
  });

  it("patches one encoded source without detaching the request function", async () => {
    const request = vi.fn().mockResolvedValue(response({ source: decision() }));

    await expect(
      updateSourceDecision("2001:db8::1", { decision: "authorized" }, request),
    ).resolves.toEqual(decision());
    expect(request).toHaveBeenCalledWith("/api/v1/sources/2001%3Adb8%3A%3A1", {
      method: "PATCH",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "authorized" }),
    });
  });

  it("posts an explicit bounded bulk mutation shape", async () => {
    const request = vi.fn().mockResolvedValue(response({ applied: [decision()], rejected: [] }));

    const result = await updateSourceDecisions(
      ["192.0.2.1"],
      { decision: "forwarder", tags: ["transactional"] },
      request,
    );

    expect(result).toEqual({ applied: [decision()], rejected: [] });
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      sourceIps: ["192.0.2.1"],
      decision: "forwarder",
      tags: ["transactional"],
    });
  });

  it("accounts for every selected item, whatever the server answers", async () => {
    const sources = Array.from({ length: 101 }, (_, index) => `domain:${index}`);
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          applied: sources.slice(0, 98).map((entityKey) => ({ entityKey })),
          rejected: [{ entityKey: "domain:98", reason: "Source not found." }],
        }),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: () => Promise.resolve({ status: "error", error: { message: "Rate limit exceeded" } }),
      })
      .mockRejectedValueOnce(new Error("Connection lost"));

    const outcome = await decideInBulk({ sources, addresses: ["192.0.2.1"] }, "forwarder", request);

    expect(request.mock.calls.map(([path]) => path)).toEqual([
      "/api/v1/source-entities/decisions",
      "/api/v1/source-entities/decisions",
      "/api/v1/sources/decisions",
    ]);
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      entityKeys: sources.slice(0, 100),
      decision: "forwarder",
    });
    expect(outcome.applied).toHaveLength(98);
    expect(outcome.rejected).toEqual([
      { kind: "source", id: "domain:98", reason: "Source not found." },
      { kind: "source", id: "domain:100", reason: "Rate limit exceeded" },
    ]);
    expect(outcome.unconfirmed).toEqual([
      { kind: "source", id: "domain:99", reason: "The server did not report a result" },
      { kind: "address", id: "192.0.2.1", reason: "Connection lost" },
    ]);
  });

  it("loads newest decision history through default GET semantics", async () => {
    const history = [{ at: "2026-08-19T12:00:00.000Z" }];
    const request = vi.fn().mockResolvedValue(response({ history }));

    await expect(fetchSourceDecisionHistory("192.0.2.1", 50, request)).resolves.toEqual(history);
    expect(request.mock.calls[0][0]).toBe("/api/v1/sources/192.0.2.1/history?limit=50");
    expect(request.mock.calls[0][1]).toEqual({
      method: "GET",
      headers: { accept: "application/json" },
    });
  });

  it("persists an explicit onboarding resolution", async () => {
    const request = vi.fn().mockResolvedValue(response({ source: decision() }));

    await expect(
      updateSenderOnboarding("2001:db8::1", { kind: "unauthorized" }, request),
    ).resolves.toEqual(decision());
    expect(request).toHaveBeenCalledWith("/api/v1/sources/2001%3Adb8%3A%3A1/onboarding", {
      method: "PATCH",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "unauthorized" }),
    });
  });

  it("renders lifecycle age, authentication, enrichment and domain evidence", () => {
    const markup = renderToStaticMarkup(
      createElement(SenderOnboardingQueue, {
        entries: [onboardingEntry("192.0.2.1")],
      }),
    );

    expect(markup).toContain("Needs investigation");
    expect(markup).toContain("19 days in queue");
    expect(markup).toContain("DKIM pass - SPF fail");
    expect(markup).toContain("mail.example.invalid");
    expect(markup).toContain("example.invalid: fail");
  });

  it("shows the source decision that applies while an address needs investigation", () => {
    const markup = renderToStaticMarkup(
      createElement(SenderOnboardingQueue, {
        entries: [{ ...onboardingEntry("192.0.2.1"), decision: "authorized" }],
      }),
    );

    expect(markup).toContain("1 waiting, 0 resolved");
    expect(markup).toContain("its source&#x27;s decision applies: Authorized");
  });

  it("disables every onboarding action while one resolution is in flight", () => {
    const markup = renderToStaticMarkup(
      createElement(SenderOnboardingQueue, {
        entries: [onboardingEntry("192.0.2.1"), onboardingEntry("192.0.2.2")],
        busy: true,
        onResolve: () => {},
      }),
    );

    expect(markup.match(/ disabled=""/gu)).toHaveLength(8);
    expect(markup).toContain('aria-busy="true"');
  });

  it("announces successful and failed source mutations with distinct semantics", () => {
    const success = renderToStaticMarkup(
      createElement(SourceMutationFeedback, {
        outcome: "success",
        message: "2 applied; 0 rejected.",
      }),
    );
    const failure = renderToStaticMarkup(
      createElement(SourceMutationFeedback, {
        outcome: "failure",
        message: "The source decisions could not be stored.",
      }),
    );

    expect(success).not.toContain('role="status"');
    expect(success).not.toContain('role="alert"');
    expect(success).toContain("2 applied; 0 rejected.");
    expect(failure).toContain('role="alert"');
    expect(failure).toContain("The source decisions could not be stored.");
  });
});

function onboardingEntry(sourceIp) {
  return {
    sourceIp,
    state: "needs-investigation",
    decision: "uncategorized",
    firstSeen: "2026-08-01T00:00:00.000Z",
    lastSeen: "2026-08-19T00:00:00.000Z",
    messageCount: 12,
    authentication: { dkim: "pass", spf: "fail" },
    enrichment: {
      platformKey: null,
      platformName: null,
      ptr: "mail.example.invalid",
    },
    queueAgeDays: 19,
    stateChangedAt: "2026-08-18T00:00:00.000Z",
    policyDomains: [
      {
        domain: "example.invalid",
        firstSeen: "2026-08-01T00:00:00.000Z",
        lastSeen: "2026-08-19T00:00:00.000Z",
        messageCount: 12,
        periodsObserved: 2,
        authentication: "fail",
      },
    ],
    classification: "unknown",
  };
}

function response(data) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ status: "ok", data }),
  };
}

function decision() {
  return {
    sourceIp: "192.0.2.1",
    decision: "authorized",
    tags: [],
    note: null,
    mutedUntil: null,
    forwardingVerdict: null,
    decidedAt: "2026-08-19T12:00:00.000Z",
    decidedBy: "service-token:test-client",
  };
}
