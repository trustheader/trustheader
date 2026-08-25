import { readFileSync } from "node:fs";
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
  applyThemePreference,
  readThemePreference,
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

  it("defaults to system and returns to OS following when system is selected", () => {
    const root = { setAttribute: vi.fn() };

    expect(readThemePreference({ getItem: () => null })).toBe("system");
    applyThemePreference(root, "system");

    expect(root.setAttribute).toHaveBeenCalledWith("data-theme", "system");
  });

  it.each(["dark", "light", null, "unexpected"])(
    "restores %j before the application module runs",
    (storedTheme) => {
      const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
      const bootstrapMatch = html.match(/<script data-theme-bootstrap>([\s\S]*?)<\/script>/u);
      const moduleIndex = html.indexOf('<script type="module"');

      expect(bootstrapMatch).not.toBeNull();
      expect(bootstrapMatch?.index).toBeLessThan(moduleIndex);

      const setAttribute = vi.fn();
      vm.runInNewContext(bootstrapMatch?.[1] ?? "", {
        localStorage: { getItem: () => storedTheme },
        document: { documentElement: { setAttribute } },
      });

      expect(setAttribute).toHaveBeenCalledWith(
        "data-theme",
        storedTheme === "dark" || storedTheme === "light" ? storedTheme : "system",
      );
    },
  );
});
