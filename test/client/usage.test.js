import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { loadUsage, UsageView } from "../../src/client/usage.jsx";

const usage = {
  measuredAt: "2026-08-24T00:00:00.000Z",
  stores: [
    {
      store: "r2",
      label: "Archive (R2)",
      count: 3,
      bytes: 240,
      trend: { recentBytes: 120, previousBytes: 80 },
      unavailable: null,
    },
    {
      store: "kv",
      label: "Cache (KV)",
      count: 2,
      bytes: null,
      trend: null,
      unavailable: "Workers KV list results do not include stored value sizes.",
    },
  ],
  largestConsumers: [{ store: "d1", policyDomain: "example.invalid", count: 5, bytes: null }],
  approximateCost: {
    label: "Approximate monthly storage cost",
    amountUsd: 0.01,
    assumptions: ["Uses current measured storage only.", "Excludes KV."],
  },
};

describe("usage client surface", () => {
  it("does not replace a missing KV byte figure with a zero", () => {
    const markup = renderToStaticMarkup(createElement(UsageView, { usage }));

    expect(markup).toContain('data-screen="usage"');
    expect(markup).toContain('data-v2-dashboard="usage"');
    expect(markup).toContain('data-v2-list="usage-stores"');
    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Scrollable measured storage table"');
    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain(
      '<caption class="sr-only">Measured storage by bound service</caption>',
    );
    expect(markup).toContain("Archive (R2)");
    expect(markup).toContain("Unavailable");
    expect(markup).toContain("Workers KV list results do not include stored value sizes.");
    expect(markup).toContain("Approximate monthly storage cost");
    expect(markup).toContain("Uses current measured storage only.");
  });

  it("rejects a response that presents a store byte count without the API envelope", async () => {
    await expect(
      loadUsage(async () => new Response(JSON.stringify({ stores: usage.stores }))),
    ).rejects.toThrow("Usage data is invalid.");
  });
});
