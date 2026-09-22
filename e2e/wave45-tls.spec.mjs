import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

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
      expect(contrast.ratio, `TLS Explorer AA: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(
        4.5,
      );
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
