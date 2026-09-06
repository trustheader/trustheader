import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const domainSectionsModulePath = "../src/client/domain-sections.js";
const { DOMAIN_SECTIONS } = await import(domainSectionsModulePath);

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
  await expect(
    screen.getByRole("heading", { name: "Monitored domains", exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  const rows = screen.locator(
    '[data-v2-list="domains"] [aria-label="Monitored domains table"] tbody tr',
  );
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("example.invalid");

  await page.getByRole("link", { name: "Search", exact: true }).click();
  await expect(page.locator('[data-screen="search"]')).toBeVisible({ timeout: 30_000 });
  await expect(banner).toBeVisible();

  console.log(`Demo navigation API requests (${apiRequests.length}): ${apiRequests.join(", ")}`);
  await expect.poll(() => apiRequests.length).toBe(3);
  expect(apiRequests.toSorted()).toEqual(
    ["GET /api/v1/domains", "GET /api/v1/instance", "GET /api/v1/instance"].toSorted(),
  );
});

test("a demo indicator survives every registered app and domain surface", async ({ page }) => {
  await page.route("**/api/v1/instance", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ apiVersion: "v1", status: "ok", data: { demoMode: true } }),
    }),
  );
  await page.goto("/domains");
  const banner = page.locator('[data-demo-mode="true"]');
  await expect(banner).toBeVisible({ timeout: 30_000 });

  const appHrefs = await page
    .locator('nav[aria-label="Primary navigation"] a[href]')
    .evaluateAll((links) =>
      [...new Set(links.map((link) => link.getAttribute("href")))].filter(
        (href) => typeof href === "string",
      ),
    );
  expect(appHrefs.length).toBeGreaterThan(0);
  console.log(`Demo app surfaces (${appHrefs.length}): ${appHrefs.join(", ")}`);

  for (const href of appHrefs) {
    await page.goto(href);
    await expect(banner).toBeVisible({ timeout: 30_000 });
  }

  const domainSurfaceHrefs = DOMAIN_SECTIONS.map(
    (/** @type {{ path: string }} */ section) => `/domains/example.invalid/${section.path}`,
  );
  expect(domainSurfaceHrefs.length).toBeGreaterThan(0);
  console.log(
    `Demo domain surfaces (${domainSurfaceHrefs.length}): ${domainSurfaceHrefs.join(", ")}`,
  );
  for (const href of domainSurfaceHrefs) {
    await page.goto(href);
    await expect(banner).toBeVisible({ timeout: 30_000 });
  }
});
