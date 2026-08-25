import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("a demo instance visibly identifies a populated fictional dataset on every view", async ({
  page,
}) => {
  /** @type {string[]} */
  const apiRequests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) {
      apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
    }
  });

  await page.goto("/domains");
  const banner = page.locator('[data-demo-mode="true"]');
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toContainText("Fictional evaluation data only");

  const screen = page.locator('[data-screen="domains"]');
  await expect(screen.getByRole("heading", { name: "Monitored domains", exact: true })).toBeVisible(
    {
      timeout: 30_000,
    },
  );
  const rows = screen.locator("ul.domain-list > li.domain-list-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("example.invalid");

  await page.getByRole("link", { name: "Search", exact: true }).click();
  await expect(page.locator('[data-screen="search"]')).toBeVisible({ timeout: 30_000 });
  await expect(banner).toBeVisible();

  await expect.poll(() => apiRequests.length).toBe(2);
  expect(apiRequests.toSorted()).toEqual(
    ["GET /api/v1/domains", "GET /api/v1/instance"].toSorted(),
  );
});
