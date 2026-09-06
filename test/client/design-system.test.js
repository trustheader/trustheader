import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { buildComplianceTrendOption } from "../../src/client/compliance-trend.jsx";
import { readThemePreference, writeThemePreference } from "../../src/client/theme-preference.js";

const foundationStyles = readFileSync(
  new URL("../../src/client/foundation.css", import.meta.url),
  "utf8",
);

describe("TrustHeader design system", () => {
  it("keeps keyboard focus visible through the active theme token", () => {
    expect(foundationStyles).toMatch(
      /\.explanation > summary:focus-visible\s*{[^}]*outline: 3px solid var\(--focus\)/s,
    );
  });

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
