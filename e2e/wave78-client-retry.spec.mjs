import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("search repeats only its failed read and recovers", async ({ page }) => {
  const query = "retry-proof.invalid";
  let reads = 0;
  /** @type {string[]} */
  const mutations = [];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
      await route.abort();
      return;
    }
    if (new URL(request.url()).pathname !== "/api/v1/search") return route.fallback();

    reads += 1;
    if (reads === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ status: "error", error: { message: "Synthetic read failure." } }),
      });
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "ok",
        data: {
          query,
          groups: ["domains", "sources", "selectors", "reporters", "reports"].map((kind) => ({
            kind,
            label: kind,
            results:
              kind === "domains"
                ? [
                    {
                      label: query,
                      detail: "Synthetic result",
                      href: "/domains/retry-proof.invalid",
                    },
                  ]
                : [],
          })),
          totalResults: 1,
          truncated: false,
        },
      }),
    });
  });

  await page.goto(`/search?q=${encodeURIComponent(query)}`, { waitUntil: "domcontentloaded" });
  const screen = page.locator('[data-screen="search"]');
  const error = screen.getByRole("alert").filter({ hasText: "Synthetic read failure." });
  await expect(error).toBeVisible();
  await expect(
    screen.getByRole("button", { name: "Retry loading this view", exact: true }),
  ).toBeVisible();

  await screen.getByRole("button", { name: "Retry loading this view", exact: true }).click();
  await expect.poll(() => reads).toBe(2);
  await expect(screen.getByRole("alert")).toHaveCount(0);
  await expect(screen.locator("[data-search-results]")).toBeVisible();
  expect(reads).toBe(2);
  expect(mutations).toEqual([]);
});
