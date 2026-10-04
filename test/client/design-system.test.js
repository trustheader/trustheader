import { describe, expect, it } from "vitest";

import { buildComplianceTrendOption } from "../../src/client/compliance-trend.jsx";

describe("TrustHeader design system", () => {
  it("keeps an explicit reporting gap out of the chart series", () => {
    const option = buildComplianceTrendOption([
      {
        date: "2026-08-18",
        gap: true,
        alignedPassMessages: null,
        totalMessages: null,
        alignedPassRate: 100,
      },
    ]);

    expect(option.series[0].data).toEqual([null]);
  });
});
