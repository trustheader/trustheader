import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees the effective raw-archive policy and reclaim preview", async ({ page }) => {
  /** @type {string[]} */
  const requests = [];
  /** @type {number[]} */
  const responses = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/retention") {
      requests.push(url.pathname);
    }
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/retention") {
      responses.push(response.status());
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Retention", exact: true }).click();
  await expect(page).toHaveURL(/\/retention$/u);

  const screen = page.locator('[data-screen="retention"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(screen.locator("[data-retention-mode]")).toBeVisible();
  await expect.poll(() => requests).toEqual(["/api/v1/retention"]);
  await expect.poll(() => responses).toEqual([200]);
  await expect(screen.getByRole("table", { name: "Raw archive reclaim preview" })).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
});

test("an expired report stays visible without raw actions", async ({ page }) => {
  const reportId = 288000007;
  await page.goto(`/reports?policyDomain=${encodeURIComponent("example.invalid")}`);

  const browser = page.getByRole("region", { name: "Report browser", exact: true });
  await expect(browser).toBeVisible({ timeout: 30_000 });
  const row = browser.locator(`tr[data-report-row="${String(reportId)}"]`);
  await expect(row, "the populated retention fixture must be present").toHaveCount(1);
  await expect(row).toContainText("Archive expired");
  await expect(row.getByRole("link", { name: "Download", exact: true })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Reprocess", exact: true })).toHaveCount(0);

  const detailRow = row.locator("xpath=following-sibling::tr[1]");
  await detailRow.locator("summary").click();
  await expect(detailRow).toContainText("Retention expired for this window");

  const rawResponse = await page.request.get(`/api/v1/reports/${String(reportId)}/raw`);
  expect(rawResponse.status()).toBe(410);
  await expect(rawResponse.json()).resolves.toMatchObject({
    status: "error",
    error: { code: "retention-expired" },
  });

  const reprocessResponse = await page.request.post("/api/v1/reports/reprocess", {
    headers: { "content-type": "application/json" },
    data: { reportId },
  });
  expect(reprocessResponse.status()).toBe(410);
  await expect(reprocessResponse.json()).resolves.toMatchObject({
    status: "error",
    error: { code: "retention-expired" },
  });
});
