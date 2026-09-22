import { describe, expect, it } from "vitest";

import { buildComplianceTrendOption } from "../../src/client/compliance-trend.jsx";
import { readThemePreference, writeThemePreference } from "../../src/client/theme-preference.js";

describe("TrustHeader design system", () => {
  it("persists only supported theme preferences", () => {
    const values = new Map();
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    };

    expect(readThemePreference(storage)).toBe("system");
    writeThemePreference(storage, "dark");
    expect(readThemePreference(storage)).toBe("dark");
    values.set("trustheader-theme", "unexpected");
    expect(readThemePreference(storage)).toBe("system");
  });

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
