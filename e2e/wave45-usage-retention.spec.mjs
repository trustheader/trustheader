import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectV2 = readV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/**
 * @typedef {{
 *   route: string;
 *   endpoint: string;
 *   screen: string;
 *   marker: string;
 *   tableMarker: string;
 *   tableName: string;
 *   regionName: string;
 * }} Surface
 */

/** @type {readonly Surface[]} */
const surfaces = [
  {
    route: "/usage",
    endpoint: "/api/v1/usage",
    screen: "usage",
    marker: '[data-v2-dashboard="usage"]',
    tableMarker: '[data-v2-list="usage-stores"]',
    tableName: "Measured storage by bound service",
    regionName: "Scrollable measured storage table",
  },
  {
    route: "/retention",
    endpoint: "/api/v1/retention",
    screen: "retention",
    marker: '[data-v2-list="retention"]',
    tableMarker: '[data-v2-list="retention"]',
    tableName: "Raw archive reclaim preview",
    regionName: "Scrollable raw archive reclaim preview",
  },
];

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const surface of surfaces) {
  for (const [theme, viewportName, viewport] of appearances) {
    test(`${surface.screen} retains live measured data in ${theme} at ${viewportName} width`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript((preference) => {
        localStorage.setItem("trustheader-theme", preference);
      }, theme);

      const live = await liveSnapshot(page, surface.endpoint);
      const response = await page.goto(surface.route, {
        waitUntil: "domcontentloaded",
      });
      expect(response?.ok()).toBe(true);

      const screen = page.locator(`[data-screen="${surface.screen}"]`);
      await expect(screen).toBeVisible({ timeout: 30_000 });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

      const marker = screen.page().locator(surface.marker);
      if (expectV2) {
        await expect(marker).toHaveCount(1);
      } else {
        await expect(marker).toHaveCount(0);
      }

      const table = screen.getByRole("table", {
        name: surface.tableName,
        exact: true,
      });
      await expect(table).toBeVisible();
      await expect(table.locator("caption")).toHaveCount(1);
      const headers = table.locator("thead th");
      expect(await headers.count(), `${surface.screen} table needs column headers`).toBeGreaterThan(
        0,
      );
      expect(
        await headers.evaluateAll((nodes) =>
          nodes.every((node) => node.getAttribute("scope") === "col"),
        ),
      ).toBe(true);

      const rows = table.locator("tbody tr");
      await assertLoadedRows({ surface, live, rows, screen });

      if (!expectV2) return;

      const tableSurface = page.locator(surface.tableMarker);
      await expect(tableSurface).toHaveCount(1);
      const region = screen.getByRole("region", {
        name: surface.regionName,
        exact: true,
      });
      await expect(region).toBeVisible();
      await region.focus();
      await expect(region).toBeFocused();

      const geometry = await region.evaluate((element) => {
        const parentWidth = element.parentElement?.getBoundingClientRect().width ?? 0;
        return {
          clientWidth: element.clientWidth,
          parentWidth,
          scrollWidth: element.scrollWidth,
          width: element.getBoundingClientRect().width,
        };
      });
      expect(geometry.clientWidth).toBeGreaterThan(0);
      expect(geometry.width).toBeLessThanOrEqual(geometry.parentWidth + 1);
      expect(geometry.scrollWidth).toBeGreaterThanOrEqual(geometry.clientWidth);

      const focus = await focusAppearance(region);
      expect(focus.visible, `${surface.screen} table focus needs to be visible`).toBe(true);
      expect(
        focus.contrast,
        `${surface.screen} focus needs non-text contrast`,
      ).toBeGreaterThanOrEqual(3);

      const readableText = await textContrast(screen);
      expect(readableText.length, `${surface.screen} needs readable loaded text`).toBeGreaterThan(
        0,
      );
      for (const contrast of readableText) {
        expect(contrast, `${surface.screen} text must meet WCAG AA`).toBeGreaterThanOrEqual(4.5);
      }

      const pageGeometry = await page.evaluate(() => ({
        innerWidth: globalThis.innerWidth,
        scrollWidth: globalThis.document.documentElement.scrollWidth,
      }));
      expect(
        pageGeometry.scrollWidth,
        `${surface.screen} must not overflow the document`,
      ).toBeLessThanOrEqual(pageGeometry.innerWidth);
    });
  }
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} endpoint
 * @returns {Promise<Record<string, unknown>>}
 */
async function liveSnapshot(page, endpoint) {
  const response = await page.request.get(endpoint, {
    headers: { accept: "application/json" },
  });
  expect(response.ok()).toBe(true);
  /** @type {unknown} */
  const body = await response.json();
  if (!isRecord(body) || body.status !== "ok" || !isRecord(body.data)) {
    throw new Error(`${endpoint} did not return a valid live API envelope.`);
  }
  return body.data;
}

/**
 * @param {{
 *   surface: Surface;
 *   live: Record<string, unknown>;
 *   rows: import("@playwright/test").Locator;
 *   screen: import("@playwright/test").Locator;
 * }} input
 */
async function assertLoadedRows({ surface, live, rows, screen }) {
  if (!Array.isArray(live.stores)) {
    throw new Error(`${surface.endpoint} live response has no stores array.`);
  }

  if (surface.screen === "usage") {
    expect(
      live.stores.length,
      "usage response must include bound-store measurements",
    ).toBeGreaterThan(0);
    await expect(rows).toHaveCount(live.stores.length);
    for (const store of live.stores) {
      if (!isRecord(store) || typeof store.label !== "string" || store.label === "") {
        throw new Error("Usage response has an invalid store label.");
      }
      await expect(
        screen.getByRole("row", {
          name: new RegExp(escapeRegExp(store.label), "u"),
        }),
      ).toBeVisible();
    }
    return;
  }

  if (live.mode !== "keep-forever" && live.mode !== "window") {
    throw new Error("Retention response has an invalid policy mode.");
  }
  await expect(screen.locator("[data-retention-mode]")).toHaveAttribute(
    "data-retention-mode",
    live.mode,
  );
  await expect(rows).toHaveCount(live.stores.length);

  if (live.stores.length === 0) {
    expect(live.mode, "an empty reclaim preview must be the configured keep-forever state").toBe(
      "keep-forever",
    );
    await expect(
      screen.getByText(
        "No deletion window is configured, so scheduled raw-archive reclamation is disabled.",
        { exact: true },
      ),
    ).toBeVisible();
    return;
  }

  for (const store of live.stores) {
    if (!isRecord(store) || typeof store.label !== "string" || store.label === "") {
      throw new Error("Retention response has an invalid store label.");
    }
    await expect(
      screen.getByRole("row", {
        name: new RegExp(escapeRegExp(store.label), "u"),
      }),
    ).toBeVisible();
  }
}

/** @param {import("@playwright/test").Locator} locator */
async function focusAppearance(locator) {
  return locator.evaluate((element) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d", { colorSpace: "srgb" });
      if (context === null) throw new Error("Canvas color measurement is unavailable.");
      /** @type {string[]} */
      const colors = [];
      /** @type {Element | null} */
      let current = node;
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
    /** @param {string} value */
    const relativeLuminance = (value) => {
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
      const rgb = value.startsWith("color(srgb")
        ? numbers.slice(0, 3)
        : numbers.slice(0, 3).map((channel) => channel / 255);
      const weights = [0.2126, 0.7152, 0.0722];
      return rgb
        .map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        )
        .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
    };
    /**
     * @param {string} foreground
     * @param {string} background
     */
    const contrastRatio = (foreground, background) => {
      const first = relativeLuminance(foreground);
      const second = relativeLuminance(background);
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };
    const style = globalThis.getComputedStyle(element);
    return {
      contrast: contrastRatio(
        style.outlineColor,
        effectiveBackground(
          Number.parseFloat(style.outlineOffset) > 0 ? (element.parentElement ?? element) : element,
        ),
      ),
      visible: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0,
    };
  });
}

/** @param {import("@playwright/test").Locator} locator */
async function textContrast(locator) {
  return locator.locator("h1, h2, p, li, th, td, code, span").evaluateAll((nodes) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d", { colorSpace: "srgb" });
      if (context === null) throw new Error("Canvas color measurement is unavailable.");
      /** @type {string[]} */
      const colors = [];
      /** @type {Element | null} */
      let current = node;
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
    /** @param {string} value */
    const relativeLuminance = (value) => {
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
      const rgb = value.startsWith("color(srgb")
        ? numbers.slice(0, 3)
        : numbers.slice(0, 3).map((channel) => channel / 255);
      const weights = [0.2126, 0.7152, 0.0722];
      return rgb
        .map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        )
        .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
    };
    /**
     * @param {string} foreground
     * @param {string} background
     */
    const contrastRatio = (foreground, background) => {
      const first = relativeLuminance(foreground);
      const second = relativeLuminance(background);
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };
    return nodes
      .filter((node) => {
        const bounds = node.getBoundingClientRect();
        const style = globalThis.getComputedStyle(node);
        return (
          node.textContent?.trim() &&
          bounds.width > 0 &&
          bounds.height > 0 &&
          style.visibility !== "hidden" &&
          style.opacity !== "0"
        );
      })
      .map((node) =>
        contrastRatio(globalThis.getComputedStyle(node).color, effectiveBackground(node)),
      );
  });
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function readV2Expectation() {
  const value = process.env.WAVE45_EXPECT_USAGE_RETENTION_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_USAGE_RETENTION_V2 must be 0 or 1 when supplied.");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
