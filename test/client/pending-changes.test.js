import { describe, expect, it, vi } from "vitest";

import { submitPendingChangeDecision } from "../../src/client/pending-changes.jsx";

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
