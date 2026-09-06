import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", number])[]} */
const appearances = [
  ["light", 1440],
  ["dark", 1440],
  ["light", 390],
  ["dark", 390],
];

for (const [theme, width] of appearances) {
  test(`Compliance trend preserves observed daily results in ${theme} at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
    const inventory = await page.request.get("/api/v1/domains");
    expect(inventory.ok()).toBe(true);
    const domain = (await inventory.json()).data.domains[0]?.domain;
    if (typeof domain !== "string")
      throw new Error("A monitored domain is required for trend proof.");
    const responseReady = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/assessment-surface",
    );
    await page.goto(`/assessments?policyDomain=${encodeURIComponent(domain)}`);
    const response = await responseReady;
    expect(response.ok()).toBe(true);
    const trend = (await response.json()).data.complianceTrend;
    expect(trend.points.length).toBeGreaterThan(0);
    const panel = page.locator('[aria-labelledby="compliance-trend-heading"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator("tbody tr")).toHaveCount(trend.points.length);
    await expect(panel.locator('tbody tr[data-state="gap"]')).toHaveCount(
      trend.points.filter(/** @param {{gap:boolean}} point */ (point) => point.gap).length,
    );
    const chart = panel.locator('.compliance-trend-chart[role="img"]');
    await expect(chart).not.toHaveAttribute("aria-busy", "true");
    await expect(chart.locator("svg").first()).toBeVisible();
    expect(
      await chart.evaluate((element) => element.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(240);
    const region = panel.getByRole("region", { name: "Scrollable daily results table" });
    await page.keyboard.press("Tab");
    await region.focus();
    await expect(region).toBeFocused();
    const focus = await focusAppearance(region);
    expect(focus.visible).toBe(true);
    expect(focus.contrast).toBeGreaterThanOrEqual(3);
    const geometry = await region.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      parentWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
    }));
    expect(geometry.width).toBeLessThanOrEqual(geometry.parentWidth + 1);
    const contrasts = await textContrast(panel);
    expect(contrasts.length).toBeGreaterThan(0);
    for (const pair of contrasts)
      expect(pair.ratio, JSON.stringify(pair)).toBeGreaterThanOrEqual(4.5);
    const refreshed = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/v1/assessment-surface" && url.searchParams.get("rangeDays") === "7"
      );
    });
    await panel
      .getByRole("combobox", { name: "Compliance trend reporting range" })
      .selectOption("7");
    expect((await refreshed).ok()).toBe(true);
    await expect(panel.locator("tbody tr")).toHaveCount(7);
  });
}
