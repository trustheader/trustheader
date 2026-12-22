import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an expired report stays visible without raw actions", async ({ page }) => {
  const reportId = 10007;
  await page.goto(`/reports?policyDomain=${encodeURIComponent("example.invalid")}`);

  const browser = page.getByRole("region", { name: "Report browser", exact: true });
  await expect(browser).toBeVisible({ timeout: 30_000 });
  const row = browser.locator(`tr[data-report-row="${String(reportId)}"]`);
  await expect(row, "the populated retention fixture must be present").toHaveCount(1);
  await expect(row).toContainText("Archive expired");

  await row.getByRole("button", { name: "Receipt evidence", exact: true }).click();
  const detail = page.locator("#report-evidence-detail");
  await expect(detail).toContainText("Retention expired for this window");
  await expect(detail.getByRole("link", { name: "Download", exact: true })).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Reprocess", exact: true })).toHaveCount(0);

  // A report that still has its archive offers both, so their absence above means something.
  const kept = browser.locator('tr[data-report-row="10006"]');
  await kept.getByRole("button", { name: "Receipt evidence", exact: true }).click();
  await expect(detail.getByRole("link", { name: "Download", exact: true })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Reprocess", exact: true })).toBeVisible();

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
