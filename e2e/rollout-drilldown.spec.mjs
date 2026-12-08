import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("rollout opens one stored assessment without publishing or reloading evidence", async ({
  page,
}) => {
  test.setTimeout(75_000);
  /** @type {string[]} */
  const rolloutReads = [];
  /** @type {string[]} */
  const prohibitedRequests = [];
  await page.route(/\/api\/v1\//u, (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") {
      prohibitedRequests.push(request.method());
      return route.abort();
    }
    if (path === "/api/v1/rollout") rolloutReads.push(request.method());
    return route.continue();
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/rollout");
  const screen = page.locator('[data-screen="rollout"]');
  const summary = screen.getByRole("group", { name: "Domain rollout summaries" });
  // Require a loaded domain on both versions. The old expanded surface then fails at the marker.
  await expect(summary.getByRole("heading", { level: 2 }).first()).toBeVisible({ timeout: 60_000 });
  await expect(summary).toHaveAttribute("data-rollout-summary", "");
  expect(rolloutReads).toEqual(["GET"]);

  const link = summary.getByRole("link").first();
  const href = await link.getAttribute("href");
  expect(href?.startsWith("/rollout?domain=")).toBe(true);
  await link.click();
  const detail = screen.locator("[data-rollout-detail]");
  await expect(detail).toBeVisible();
  await expect(summary).toHaveCount(0);
  const selected = new URL(page.url()).searchParams.get("domain");
  const heading = detail.getByRole("heading", { level: 1 });
  expect(selected !== null && selected === (await heading.textContent())?.trim()).toBe(true);
  await expect(detail.getByRole("region", { name: "Next DNS record" })).toBeVisible();
  expect(await screen.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await screen.getByRole("link", { name: "All rollout domains" }).click();
  await expect(summary.getByRole("heading", { level: 2 }).first()).toBeVisible();
  expect(rolloutReads).toEqual(["GET"]);
  expect(prohibitedRequests).toEqual([]);
});
