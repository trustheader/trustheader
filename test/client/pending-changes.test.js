import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  PendingChangeReview,
  submitPendingChangeDecision,
} from "../../src/client/pending-changes.jsx";

describe("pending-change review", () => {
  const change = {
    id: "01K3C00000000000000000001",
    recordName: "_dmarc.example.invalid",
    recordType: "TXT",
    state: "pending",
    currentValues: ["v=DMARC1; p=none"],
    proposedValues: ["v=DMARC1; p=reject"],
    evidence: {
      previousObservedAt: "2026-09-01T00:00:00Z",
      currentObservedAt: "2026-09-02T00:00:00Z",
    },
  };

  it("shows the observed and proposed values before the explicit approval action", () => {
    const markup = renderToStaticMarkup(createElement(PendingChangeReview, { change }));
    expect(markup).toContain("Current observed value");
    expect(markup).toContain("v=DMARC1; p=none");
    expect(markup).toContain("Proposed managed value");
    expect(markup).toContain("v=DMARC1; p=reject");
    expect(markup.indexOf("Proposed managed value")).toBeLessThan(
      markup.indexOf("Approve and apply"),
    );
    expect(markup).toContain("Decline");
    expect(markup).toContain('aria-labelledby="pending-change-review-heading"');
  });

  it("does not offer a second decision for an already applied change", () => {
    const markup = renderToStaticMarkup(
      createElement(PendingChangeReview, { change: { ...change, state: "applied" } }),
    );
    expect(markup).toContain("Proposed managed value");
    expect(markup).not.toContain("Approve and apply");
    expect(markup).not.toContain("Decline");
  });

  it("disables both decision actions while the selected change is submitting", () => {
    const markup = renderToStaticMarkup(createElement(PendingChangeReview, { change, busy: true }));
    expect(markup.match(/<button\b[^>]*disabled=""/gu)).toHaveLength(2);
  });
});

describe("pending-change decisions", () => {
  it("rejects failed decision requests with a stable operator-facing message", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));

    await expect(
      submitPendingChangeDecision("01K3C00000000000000000001", "approve", request),
    ).rejects.toThrow("Pending change decision was rejected.");
  });

  it("rejects an error envelope and preserves its server-provided message", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        Response.json({ status: "error", error: { message: "Approval is no longer valid." } }),
      ),
    );

    await expect(
      submitPendingChangeDecision("01K3C00000000000000000001", "approve", request),
    ).rejects.toThrow("Approval is no longer valid.");
  });
});
