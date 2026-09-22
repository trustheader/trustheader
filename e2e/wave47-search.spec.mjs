import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @typedef {"light" | "dark"} Theme */

/** @type {readonly (readonly [Theme, "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

/** @type {readonly (readonly [string, string])[]} */
const groups = [
  ["domains", "Monitored domains"],
  ["sources", "Source addresses"],
  ["selectors", "DKIM selectors"],
  ["reporters", "Reporters"],
  ["reports", "Report IDs"],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Search grouped List renders in ${theme} at ${viewportName} width`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    /** @type {string[]} */
    const apiRequests = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/v1/search") {
        apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
      }
    });

    const domainsResponse = await page.request.get("/api/v1/domains", {
      headers: { accept: "application/json" },
    });
    expect(domainsResponse.ok()).toBe(true);
    const domainsBody = await domainsResponse.json();
    const domain = domainsBody?.data?.domains?.[0]?.domain;
    if (typeof domain !== "string" || domain === "") {
      throw new Error("A monitored domain is required for populated global-search proof.");
    }

    const response = await page.goto("/search", { waitUntil: "domcontentloaded" });
    expect(response?.ok()).toBe(true);
    const screen = page.locator('[data-screen="search"][data-v2-list="search"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const form = page.getByRole("form", { name: "Search monitored data" });
    const input = form.locator('input[name="q"]');
    await input.fill(domain);
    await form.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/search\\?q=${escapeRegExp(encodeURIComponent(domain))}$`, "u"),
    );

    await expect(screen).toBeVisible({ timeout: 30_000 });
    const groupedResults = screen.locator("[data-search-results]");
    await expect(groupedResults).toBeVisible();
    const resultGroups = groupedResults.locator("[data-search-group]");
    await expect(resultGroups).toHaveCount(groups.length);

    for (const [kind, label] of groups) {
      const group = groupedResults.locator(`[data-search-group="${kind}"]`);
      await expect(group).toHaveCount(1);
      await expect(group.getByRole("heading", { name: label, exact: true })).toBeVisible();
      const rows = group.locator("tbody tr");
      expect(await rows.count(), `${label} must be capped at eight rows`).toBeLessThanOrEqual(8);
      if ((await rows.count()) === 0) {
        await expect(group.getByText("No matches.", { exact: true })).toBeVisible();
      }
    }

    const matchingSection = groupedResults.locator('[data-search-group="domains"]');
    await expect(matchingSection.getByRole("link", { name: domain, exact: true })).toHaveAttribute(
      "href",
      `/domains/${encodeURIComponent(domain)}`,
    );

    const tables = groupedResults.locator("table");
    const tableCount = await tables.count();
    expect(tableCount, "A populated search must retain at least one result table").toBeGreaterThan(
      0,
    );
    for (let index = 0; index < tableCount; index += 1) {
      const table = tables.nth(index);
      await expect(table.locator("caption")).toHaveCount(1);
      expect(
        await table
          .locator("thead th")
          .evaluateAll((nodes) => nodes.every((node) => node.getAttribute("scope") === "col")),
      ).toBe(true);
    }

    const scrollRegions = groupedResults.locator("[data-search-results-region]");
    expect(await scrollRegions.count()).toBe(tableCount);
    const firstRegion = scrollRegions.first();
    await page.keyboard.press("Tab");
    await firstRegion.focus();
    await expect(firstRegion).toBeFocused();
    const focus = await focusAppearance(firstRegion);
    expect(focus.visible, "Search result focus must be visible").toBe(true);
    expect(
      focus.contrast,
      "Search result focus must meet WCAG non-text contrast",
    ).toBeGreaterThanOrEqual(3);

    const regionGeometry = await firstRegion.evaluate((element) => ({
      clientWidth: element.clientWidth,
      parentWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
      scrollWidth: element.scrollWidth,
      width: element.getBoundingClientRect().width,
    }));
    expect(regionGeometry.clientWidth).toBeGreaterThan(0);
    expect(regionGeometry.width).toBeLessThanOrEqual(regionGeometry.parentWidth + 1);
    expect(regionGeometry.scrollWidth).toBeGreaterThanOrEqual(regionGeometry.clientWidth);

    const readableText = await textContrast(screen);
    expect(readableText.length, "Search must expose readable result text").toBeGreaterThan(0);
    for (const contrast of readableText) {
      expect(contrast.ratio, `Search AA: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
    }

    expect(await screen.locator('[role="checkbox"], [data-slot="checkbox"]').count()).toBe(0);
    expect(await page.locator('[data-search-results] [role="region"]').count()).toBe(tableCount);

    const absent = `wave47-no-match-${Date.now()}`;
    await input.fill(absent);
    await form.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/search\\?q=${escapeRegExp(encodeURIComponent(absent))}$`, "u"),
    );
    const empty = page.getByRole("region", { name: "No search results", exact: true });
    await expect(empty).toBeVisible({ timeout: 30_000 });
    await expect(empty.getByRole("heading", { name: `No results for “${absent}”` })).toBeVisible();
    for (const [, label] of groups) {
      await expect(empty).toContainText(new RegExp(escapeRegExp(label), "iu"));
    }
    await expect(page.locator("[data-search-group]")).toHaveCount(0);

    expect(apiRequests).toEqual([
      `GET /api/v1/search?q=${encodeURIComponent(domain)}`,
      `GET /api/v1/search?q=${encodeURIComponent(absent)}`,
    ]);
  });
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
