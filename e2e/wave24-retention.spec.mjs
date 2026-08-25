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
