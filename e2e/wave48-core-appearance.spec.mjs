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
  test(`Core ready surfaces ${theme} ${width}`, async ({ page }) => {
    const domain = process.env.WAVE19_DOMAIN;
    if (!domain) throw new Error("Configured monitored domain required.");
    await appearance(page, theme, width);
    let mutations = 0;
    await page.route("**/api/**", async (route) => {
      if (route.request().method() !== "GET") {
        mutations += 1;
        await route.abort();
      } else await route.continue();
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const overview = page.locator('[data-screen="overview"]');
    await expect(overview.locator('[data-v2-stat-strip="overview-primary"]')).toBeVisible();
    await readable(page, overview);
    const guidance = overview.locator('summary[aria-controls="overview-guidance-content"]');
    await guidance.focus();
    await expect(guidance).toBeFocused();
    await expect
      .poll(async () => (await focusAppearance(guidance)).contrast)
      .toBeGreaterThanOrEqual(3);
    await guidance.press("Enter");
    await expect(page.locator("#overview-guidance-content")).toBeVisible();
    await readable(page, overview);

    await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    const reports = page.locator('[data-screen="reports"]');
    await expect(reports.locator('[data-v2-list="report-browser"]')).toBeVisible();
    await expect(reports.locator("tbody tr").first()).toBeVisible();
    await readable(page, reports);

    await page.goto(`/assessments?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    const assessments = page.locator('[data-screen="assessments"]');
    await expect(assessments).toBeVisible();
    await expect(assessments.locator("article").first()).toBeVisible();
    await readable(page, assessments);

    await page.goto("/spam-check", { waitUntil: "domcontentloaded" });
    const spam = page.locator('[data-v2-findings="spam-check"]');
    await expect(spam.getByRole("button", { name: "Analyze message" })).toBeDisabled();
    await readable(page, spam);
    let mockedPosts = 0;
    let failResult = false;
    await page.route("**/api/v1/spam-check", async (route) => {
      expect(route.request().method()).toBe("POST");
      mockedPosts += 1;
      await route.fulfill({
        status: failResult ? 503 : 200,
        contentType: "application/json",
        body: JSON.stringify(
          failResult
            ? { status: "error", error: { message: "Synthetic unavailable state." } }
            : {
                status: "ok",
                data: {
                  score: 1,
                  rules: [
                    {
                      name: "SYNTHETIC_RULE",
                      score: 1,
                      description: "Synthetic finding evidence.",
                    },
                  ],
                  report: "Synthetic structural report.",
                },
              },
        ),
      });
    });
    await spam.getByLabel("Raw message file", { exact: false }).setInputFiles({
      name: "synthetic.eml",
      mimeType: "message/rfc822",
      buffer: Buffer.from("X-Synthetic: fixture\r\n\r\n"),
    });
    expect(mockedPosts).toBe(0);
    await spam.getByRole("button", { name: "Analyze message" }).click();
    await expect(spam.locator('[data-screen="spam-check-result"]')).toBeVisible();
    await expect(spam.getByTestId("spam-check-score")).toHaveText("1");
    await readable(page, spam);
    failResult = true;
    await spam.getByRole("button", { name: "Analyze message" }).click();
    await expect(spam.getByRole("alert")).toBeVisible();
    await expect(spam.locator('[data-screen="spam-check-result"]')).toHaveCount(0);
    await readable(page, spam);
    expect(mockedPosts).toBe(2);
    expect(mutations).toBe(0);
  });

  test(`Overview loading and failed request states ${theme} ${width}`, async ({ page }) => {
    await appearance(page, theme, width);
    /** @type {(() => void) | undefined} */
    let release;
    const pending = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    await page.route("**/api/v1/overview", async (route) => {
      await pending;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          status: "error",
          error: { message: "Synthetic unavailable state." },
        }),
      });
    });
    try {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("status", { name: "Loading overview" })).toBeVisible();
    } finally {
      release?.();
    }
    const overview = page.locator('[data-screen="overview"]');
    await expect(overview.getByRole("alert")).toBeVisible();
    await readable(page, overview);
    const retry = overview.getByRole("button", { name: "Try again" });
    await retry.focus();
    await expect(retry).toBeFocused();
    await expect
      .poll(async () => (await focusAppearance(retry)).contrast)
      .toBeGreaterThanOrEqual(3);
  });
}

/** @param {import("@playwright/test").Page} page
 * @param {"light" | "dark"} theme
 * @param {number} width */
async function appearance(page, theme, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/** @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} screen */
async function readable(page, screen) {
  const samples = await textContrast(screen);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect.soft(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}
