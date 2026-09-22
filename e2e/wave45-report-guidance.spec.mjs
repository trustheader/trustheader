import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const domain = process.env.WAVE19_DOMAIN;
const expectV2 = process.env.WAVE45_EXPECT_REPORT_GUIDANCE_V2 !== "0";
test.use({ extraHTTPHeaders: accessHeaders });
/** @type {readonly (readonly ["light" | "dark", number])[]} */
const appearances = [
  ["light", 1440],
  ["dark", 1440],
  ["light", 390],
  ["dark", 390],
];
for (const [theme, width] of appearances) {
  test(`Report guidance ${theme} ${width}`, async ({ page }) => {
    if (!domain) throw new Error("A configured monitored domain is required.");
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
    const loaded = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/report-surface" &&
        response.request().method() === "GET",
    );
    await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    expect((await loaded).status()).toBe(200);
    const guidance = page.locator("#reports-guidance");
    await expect(guidance).toBeVisible();
    await expect(guidance.locator("[data-v2-guidance]")).toHaveCount(expectV2 ? 1 : 0);
    const summary = guidance.locator("summary");
    await expect(summary).toHaveAttribute("aria-controls", "reports-guidance-content");
    await summary.focus();
    await expect(summary).toBeFocused();
    const focus = await focusAppearance(summary);
    expect.soft(focus.visible).toBe(true);
    expect.soft(focus.contrast).toBeGreaterThanOrEqual(3);
    await summary.press("Enter");
    await expect(page.locator("#reports-guidance-content")).toBeVisible();
    const samples = await textContrast(guidance);
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples)
      expect.soft(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}
