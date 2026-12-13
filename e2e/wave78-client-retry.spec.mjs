import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({
  extraHTTPHeaders: {
    ...accessHeaders,
    // The deploy gate verifies the new asset version with the same directive.
    "Cache-Control": "no-cache",
  },
});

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
          groups: [
            ["domains", "Monitored domains"],
            ["sources", "Source addresses"],
            ["selectors", "DKIM selectors"],
            ["reporters", "Reporters"],
            ["reports", "Report IDs"],
          ].map(([kind, label]) => ({
            kind,
            label,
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
    screen.getByRole("button", { name: "Try again to load this view", exact: true }),
  ).toBeVisible();

  await screen.getByRole("button", { name: "Try again to load this view", exact: true }).click();
  await expect.poll(() => reads).toBe(2);
  await expect(screen.locator("[data-search-results]")).toBeVisible();
  await expect(screen.getByRole("alert")).toHaveCount(0);
  expect(reads).toBe(2);
  expect(mutations).toEqual([]);
});
