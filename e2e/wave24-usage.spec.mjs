import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees measured storage instead of the usage stub", async ({ page }) => {
  /** @type {string[]} */
  const requests = [];
  /** @type {number[]} */
  const responses = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/usage") requests.push(url.pathname);
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/usage") {
      responses.push(response.status());
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Storage and usage", exact: true }).click();
  await expect(page).toHaveURL(/\/usage$/u);

  const screen = page.locator('[data-screen="usage"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: "Storage and usage", exact: true }),
  ).toBeVisible();
  await expect.poll(() => requests).toEqual(["/api/v1/usage"]);
  await expect.poll(() => responses).toEqual([200]);

  // The prior stub had no API request, measurement table, or cost assumptions.
  await expect(
    screen.getByRole("table", { name: "Measured storage by bound service" }),
  ).toBeVisible();
  await expect(
    screen.getByRole("heading", { name: "Approximate monthly storage cost", exact: true }),
  ).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
});
