import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedTlsV2 = readTlsV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`TLS Explorer retains populated, accessible analytics in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    const domain = await firstDomainWithTlsAnalytics(page);
    const response = await page.goto(`/tls?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    expect(response?.ok()).toBe(true);

    const screen = page.getByRole("region", {
      name: "TLS delivery reporting meanings",
      exact: true,
    });
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const explorerMarker = screen.locator("[data-v2-list]");
    if (expectedTlsV2 === true) {
      await expect(explorerMarker).toHaveCount(1);
      await expect(explorerMarker).toHaveAttribute("data-v2-list", "tls");
    } else if (expectedTlsV2 === false) {
      await expect(explorerMarker).toHaveCount(0);
    }

    const isLegacyTls = expectedTlsV2 === false;
    const analytics = screen.locator(
      isLegacyTls ? "article.tls-rpt-analytics" : 'article[data-v2-list="tls"]',
    );
    await expect(analytics).toBeVisible();
    await expect(
      analytics.getByRole("heading", { name: "Reported TLS delivery", exact: true }),
    ).toBeVisible();

    // A populated tbody proves this is a real analytics response, rather than the empty state.
    const rows = analytics.locator("tbody tr");
    await expect(rows.first()).toBeVisible();
    expect(await rows.count(), "TLS Explorer must retain actual analytics rows").toBeGreaterThan(0);

    const tables = analytics.locator("table");
    const tableCount = await tables.count();
    expect(tableCount, "TLS Explorer must expose its tabular analytics").toBeGreaterThan(0);
    expect(await analytics.locator("table caption").count()).toBe(tableCount);
    const headers = analytics.locator("table th");
    expect(await headers.count(), "TLS Explorer tables must have headers").toBeGreaterThan(0);
    expect(
      await headers.evaluateAll((nodes) => nodes.every((node) => node.hasAttribute("scope"))),
    ).toBe(true);

    const scrollWrappers = analytics.locator(isLegacyTls ? ".table-scroll" : '[role="region"]');
    const scrollWrapperCount = await scrollWrappers.count();
    expect(scrollWrapperCount, "TLS Explorer must retain bounded table wrappers").toBeGreaterThan(
      0,
    );
    expect(
      await scrollWrappers.evaluateAll((nodes) => nodes.every((node) => node.tabIndex === 0)),
    ).toBe(true);
    const wrapperMeasurements = await scrollWrappers.evaluateAll((nodes) =>
      nodes.map((node) => {
        const parentWidth = node.parentElement?.getBoundingClientRect().width ?? 0;
        return {
          clientWidth: node.clientWidth,
          parentWidth,
          scrollWidth: node.scrollWidth,
          width: node.getBoundingClientRect().width,
        };
      }),
    );
    for (const measurement of wrapperMeasurements) {
      expect(measurement.clientWidth).toBeGreaterThan(0);
      expect(measurement.width).toBeLessThanOrEqual(measurement.parentWidth + 1);
      expect(measurement.scrollWidth).toBeGreaterThanOrEqual(measurement.clientWidth);
    }

    for (let index = 0; index < scrollWrapperCount; index += 1) {
      const wrapper = scrollWrappers.nth(index);
      await wrapper.focus();
      await expect(wrapper).toBeFocused();
      const focus = await focusAppearance(wrapper);
      expect(focus.visible, "TLS Explorer table wrappers need a visible focus indicator").toBe(
        true,
      );
      expect(
        focus.contrast,
        "TLS Explorer focus indicator must meet WCAG non-text contrast",
      ).toBeGreaterThanOrEqual(3);
    }

    const readableText = await textContrast(screen);
    expect(readableText.length, "TLS Explorer must have readable text").toBeGreaterThan(0);
    for (const contrast of readableText) {
      expect(contrast, "TLS Explorer text must meet WCAG AA contrast").toBeGreaterThanOrEqual(4.5);
    }

    const pageGeometry = await page.evaluate(() => ({
      innerWidth: globalThis.innerWidth,
      scrollWidth: globalThis.document.documentElement.scrollWidth,
    }));
    expect(
      pageGeometry.scrollWidth,
      "TLS Explorer must not overflow the document horizontally",
    ).toBeLessThanOrEqual(pageGeometry.innerWidth);
  });
}

/**
 * @param {import("@playwright/test").Page} page
 */
async function firstDomainWithTlsAnalytics(page) {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  /** @type {unknown} */
  const domainsBody = await domainsResponse.json();
  const domains =
    isRecord(domainsBody) && isRecord(domainsBody.data) && Array.isArray(domainsBody.data.domains)
      ? domainsBody.data.domains
      : [];

  for (const candidate of domains) {
    if (!isRecord(candidate) || typeof candidate.domain !== "string" || candidate.domain === "")
      continue;
    const response = await page.request.get(
      `/api/v1/tls?policyDomain=${encodeURIComponent(candidate.domain)}&rangeDays=30`,
      { headers: { accept: "application/json" } },
    );
    expect(response.ok()).toBe(true);
    /** @type {unknown} */
    const body = await response.json();
    const analytics =
      isRecord(body) && isRecord(body.data) && isRecord(body.data.analytics)
        ? body.data.analytics
        : null;
    if (
      analytics !== null &&
      Array.isArray(analytics.timeSeries) &&
      analytics.timeSeries.length > 0
    ) {
      return candidate.domain;
    }
  }
  throw new Error("A monitored domain with TLS-RPT analytics is required for TLS Explorer proof.");
}

/** @param {import("@playwright/test").Locator} locator */
async function focusAppearance(locator) {
  return locator.evaluate((element) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      /** @type {Element | null} */
      let current = node;
      while (current !== null) {
        const color = globalThis.getComputedStyle(current).backgroundColor;
        if (color !== "transparent" && !color.endsWith(", 0)")) return color;
        current = current.parentElement;
      }
      return "rgb(255, 255, 255)";
    };
    /** @param {string} value */
    const relativeLuminance = (value) => {
      const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
      if (value.startsWith("oklch(")) {
        const [lightness = 0, chroma = 0, hue = 0] = numbers;
        const radians = (hue * Math.PI) / 180;
        const a = chroma * Math.cos(radians);
        const b = chroma * Math.sin(radians);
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
    const background = effectiveBackground(element);
    return {
      contrast: contrastRatio(style.outlineColor, background),
      visible: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0,
    };
  });
}

/** @param {import("@playwright/test").Locator} locator */
async function textContrast(locator) {
  return locator
    .locator("h1, h2, p, label, th, td, dt, dd, summary, select, code, span")
    .evaluateAll((nodes) => {
      /** @param {Element} node */
      const effectiveBackground = (node) => {
        /** @type {Element | null} */
        let current = node;
        while (current !== null) {
          const color = globalThis.getComputedStyle(current).backgroundColor;
          if (color !== "transparent" && !color.endsWith(", 0)")) return color;
          current = current.parentElement;
        }
        return "rgb(255, 255, 255)";
      };
      /** @param {string} value */
      const relativeLuminance = (value) => {
        const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
        if (value.startsWith("oklch(")) {
          const [lightness = 0, chroma = 0, hue = 0] = numbers;
          const radians = (hue * Math.PI) / 180;
          const a = chroma * Math.cos(radians);
          const b = chroma * Math.sin(radians);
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
          return node.textContent?.trim() && bounds.width > 0 && bounds.height > 0;
        })
        .map((node) =>
          contrastRatio(globalThis.getComputedStyle(node).color, effectiveBackground(node)),
        );
    });
}

function readTlsV2Expectation() {
  const value = process.env.WAVE45_EXPECT_TLS_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_TLS_V2 must be 0 or 1 when supplied.");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
