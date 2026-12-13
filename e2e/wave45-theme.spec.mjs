import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @typedef {"system" | "light" | "dark"} ThemePreference */
/** @typedef {"light" | "dark"} ResolvedTheme */

/** @type {readonly (readonly [ThemePreference, ResolvedTheme, ResolvedTheme])[]} */
const themeCases = [
  ["system", "light", "light"],
  ["system", "dark", "dark"],
  ["light", "dark", "light"],
  ["dark", "light", "dark"],
];

for (const [preference, colorScheme, resolvedTheme] of themeCases) {
  test(`${preference} resolves every shell surface as ${resolvedTheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/not-found");

    const selector = page.getByRole("combobox", { name: "Theme" });
    if (preference !== "system") await selector.selectOption(preference);

    await expect(selector).toHaveValue(preference);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("trustheader-theme")))
      .toBe(preference);
    await page.addInitScript(() => {
      requestAnimationFrame(() => {
        /** @type {{ themeAtFirstFrame?: string | null }} */ (globalThis).themeAtFirstFrame =
          document.documentElement.getAttribute("data-theme");
      });
    });
    await page.reload();

    await expect(selector).toHaveValue(preference);
    await expect(page.locator("html")).toHaveAttribute("data-theme", resolvedTheme);
    await expect(page.locator(".app")).toHaveAttribute("data-theme", resolvedTheme);
    await expect
      .poll(() =>
        page.evaluate(
          () => /** @type {{ themeAtFirstFrame?: string | null }} */ (globalThis).themeAtFirstFrame,
        ),
      )
      .toBe(resolvedTheme);

    if (preference === "system") {
      const opposite = colorScheme === "light" ? "dark" : "light";
      await page.emulateMedia({ colorScheme: opposite });
      await expect(page.locator("html")).toHaveAttribute("data-theme", opposite);
      await expect(page.locator(".app")).toHaveAttribute("data-theme", opposite);
      await page.emulateMedia({ colorScheme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", resolvedTheme);
      await expect(page.locator(".app")).toHaveAttribute("data-theme", resolvedTheme);
    }

    const palette = await page.evaluate(() => {
      /** @param {Element} element */
      const effectiveBackground = (element) => {
        const canvas = globalThis.document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d", { colorSpace: "srgb" });
        if (context === null) throw new Error("Canvas color measurement is unavailable.");
        /** @type {string[]} */
        const colors = [];
        /** @type {Element | null} */
        let current = element;
        while (current !== null) {
          colors.push(globalThis.getComputedStyle(current).backgroundColor);
          current = current.parentElement;
        }
        context.fillStyle = "white";
        context.fillRect(0, 0, 1, 1);
        for (const color of colors.reverse()) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        }
        const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
        return `rgb(${red}, ${green}, ${blue})`;
      };
      /** @param {string} selector */
      const background = (selector) => {
        const element = document.querySelector(selector);
        if (element === null) throw new Error(`Missing ${selector}`);
        return effectiveBackground(element);
      };
      /** @param {string} selector */
      const foreground = (selector) => {
        const element = document.querySelector(selector);
        if (element === null) throw new Error(`Missing ${selector}`);
        return getComputedStyle(element).color;
      };

      return {
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        rail: background(".app-sidebar"),
        surfaces: [
          background("body"),
          background(".app"),

          background(".app-topbar"),
          background(".theme-picker"),
        ],
        mark: {
          background: background(".brand-mark"),
          color: foreground(".brand-mark"),
        },
        productName: {
          background: background(".sidebar-brand"),
          color: foreground('.sidebar-brand a[aria-label="TrustHeader home"]'),
        },
      };
    });

    expect(palette.colorScheme).toBe(resolvedTheme);
    expect(palette.rail).toBe(resolvedTheme === "light" ? "rgb(0, 63, 64)" : "rgb(0, 46, 50)");
    for (const surface of palette.surfaces) {
      if (resolvedTheme === "light") {
        expect(relativeLuminance(surface), `${surface} must use the light palette`).toBeGreaterThan(
          0.5,
        );
      } else {
        expect(relativeLuminance(surface), `${surface} must use the dark palette`).toBeLessThan(
          0.25,
        );
      }
    }
    expect(contrastRatio(palette.mark.color, palette.mark.background)).toBeGreaterThanOrEqual(3);
    expect(
      contrastRatio(palette.productName.color, palette.productName.background),
    ).toBeGreaterThanOrEqual(4.5);
  });
}

/**
 * @param {string} foreground
 * @param {string} background
 */
function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** @param {string} value */
function relativeLuminance(value) {
  const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
  if (value.startsWith("oklch(") || value.startsWith("oklab(")) {
    const [lightness = 0, chroma = 0, hue = 0] = numbers;
    const radians = (hue * Math.PI) / 180;
    const a = value.startsWith("oklab(") ? chroma : chroma * Math.cos(radians);
    const b = value.startsWith("oklab(") ? hue : chroma * Math.sin(radians);
    const l0 = lightness + 0.3963377774 * a + 0.2158037573 * b;
    const m0 = lightness - 0.1055613458 * a - 0.0638541728 * b;
    const s0 = lightness - 0.0894841775 * a - 1.291485548 * b;
    const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ].map((channel) => Math.max(0, Math.min(1, channel)));
    const [red = 0, green = 0, blue = 0] = rgb;
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }
  const [red = 0, green = 0, blue = 0] = numbers.slice(0, 3).map((channel) => channel / 255);
  const weights = [0.2126, 0.7152, 0.0722];
  return [red, green, blue]
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
    .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
}
