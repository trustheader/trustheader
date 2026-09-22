import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  SenderOnboardingQueue,
  SourceMutationFeedback,
} from "../../src/client/product-surfaces.jsx";
import {
  fetchSourceDecisionHistory,
  SourceClassificationGuidance,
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
    expect(markup).toContain('class="min-w-0"');
    expect(markup).toContain("Observed source");
  });

  it("explains classification as an auditable choice while keeping unclassified sources supported", () => {
    const markup = renderToStaticMarkup(createElement(SourceClassificationGuidance));

    expect(markup).toContain('aria-label="Optional source classification"');
    expect(markup).not.toContain('aria-labelledby="source-classification-guidance-heading"');
    expect(markup).toContain('data-source-workflow="classification-optional"');
    expect(markup).toContain("Classify a source when the decision helps");
    expect(markup).toContain("Every observed source remains in the inventory");
    expect(markup).toContain("What a source classification changes");
    expect(markup).toContain("Unclassified is a supported state");
    expect(markup).toContain("New-sender alerts stop");
    expect(markup).toContain("rollout readiness");
    expect(markup).toContain("do not change the domain posture score");
    expect(markup).toContain("audit history");
    expect(markup).toContain("<details");
    expect(markup).toContain("<summary");
    expect(markup).not.toContain("explanation-body");
  });

  it("patches one encoded source without detaching the request function", async () => {
    const request = vi.fn().mockResolvedValue(response({ source: decision() }));

    await expect(
      updateSourceDecision("2001:db8::1", { decision: "approved" }, request),
    ).resolves.toEqual(decision());
    expect(request).toHaveBeenCalledWith("/api/v1/sources/2001%3Adb8%3A%3A1", {
      method: "PATCH",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "approved" }),
    });
  });

  it("posts an explicit bounded bulk mutation shape", async () => {
    const request = vi.fn().mockResolvedValue(response({ applied: [decision()], rejected: [] }));

    const result = await updateSourceDecisions(
      ["192.0.2.1"],
      { decision: "third-party", tags: ["transactional"] },
      request,
    );

    expect(result).toEqual({ applied: [decision()], rejected: [] });
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      sourceIps: ["192.0.2.1"],
      decision: "third-party",
      tags: ["transactional"],
    });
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
      updateSenderOnboarding("2001:db8::1", { kind: "reject" }, request),
    ).resolves.toEqual(decision());
    expect(request).toHaveBeenCalledWith("/api/v1/sources/2001%3Adb8%3A%3A1/onboarding", {
      method: "PATCH",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "reject" }),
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

    expect(success).toContain('role="status"');
    expect(success).toContain("2 applied; 0 rejected.");
    expect(failure).toContain('role="alert"');
    expect(failure).toContain("The source decisions could not be stored.");
  });
});

function onboardingEntry(sourceIp) {
  return {
    sourceIp,
    state: "needs-investigation",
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
    decision: "approved",
    tags: [],
    note: null,
    mutedUntil: null,
    forwardingVerdict: null,
    decidedAt: "2026-08-19T12:00:00.000Z",
    decidedBy: "service-token:test-client",
  };
}
