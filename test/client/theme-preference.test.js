import { readFileSync } from "node:fs";
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
  applyThemePreference,
  readThemePreference,
  resolveThemePreference,
  writeThemePreference,
} from "../../src/client/theme-preference.js";

describe("theme preference", () => {
  it.each(["dark", "light"])("persists and restores an explicit %s choice", (theme) => {
    const values = new Map();
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    };

    writeThemePreference(storage, theme);

    expect(readThemePreference(storage)).toBe(theme);
  });

  it("falls back to System for an unsupported stored preference", () => {
    expect(readThemePreference({ getItem: () => "unexpected" })).toBe("system");
  });

  it("resolves System to the active OS palette before applying it", () => {
    const root = { setAttribute: vi.fn() };

    expect(readThemePreference({ getItem: () => null })).toBe("system");
    expect(resolveThemePreference("system", { matches: false })).toBe("light");
    expect(resolveThemePreference("system", { matches: true })).toBe("dark");
    applyThemePreference(root, "system", { matches: true });

    expect(root.setAttribute).toHaveBeenCalledWith("data-theme", "dark");
  });

  it.each([
    ["dark", true, "dark"],
    ["light", true, "light"],
    [null, false, "light"],
    [null, true, "dark"],
    ["unexpected", false, "light"],
  ])(
    "resolves %j with prefers-dark=%j to %s before the application module runs",
    (storedTheme, prefersDark, expectedTheme) => {
      const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
      const bootstrapMatch = html.match(/<script data-theme-bootstrap>([\s\S]*?)<\/script>/u);
      const moduleIndex = html.indexOf('<script type="module"');

      expect(bootstrapMatch).not.toBeNull();
      expect(bootstrapMatch?.index).toBeLessThan(moduleIndex);

      const setAttribute = vi.fn();
      vm.runInNewContext(bootstrapMatch?.[1] ?? "", {
        localStorage: { getItem: () => storedTheme },
        matchMedia: () => ({ matches: prefersDark }),
        document: { documentElement: { setAttribute } },
      });

      expect(setAttribute).toHaveBeenCalledWith("data-theme", expectedTheme);
    },
  );
});
