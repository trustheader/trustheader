import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const storageKey = "trustheader-policy-domain-scope";

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator keeps one compact domain scope across evidence surfaces and visits", async ({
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

  await page.goto("/not-found");
  await page.evaluate((key) => globalThis.localStorage.removeItem(key), storageKey);
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page).toHaveURL(/\/reports$/u);
  const initialScope = page.locator('[data-domain-scope="compact"]');
  await expect(initialScope).toBeVisible({ timeout: 30_000 });
  await expect(initialScope.getByText("Choose a domain to view Reports evidence.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Choose a monitored domain" })).toHaveCount(0);

  const availableOptions = initialScope.locator(
    'select[name="policyDomain"] option:not([disabled])',
  );
  await expect.poll(() => availableOptions.count()).toBeGreaterThan(0);
  const policyDomain = await availableOptions.first().getAttribute("value");
  if (policyDomain === null || policyDomain === "") {
    throw new Error("A populated monitored-domain option is required for scope persistence proof.");
  }
  await initialScope.locator('select[name="policyDomain"]').selectOption(policyDomain);
  await initialScope.getByRole("button", { name: "Apply scope", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(`/reports\\?policyDomain=${escapeRegExp(encodeURIComponent(policyDomain))}$`, "u"),
  );
  await assertCompactSelectedScope(page, policyDomain);
  await expect(page.locator('[data-screen="reports"]')).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => page.evaluate((key) => globalThis.localStorage.getItem(key), storageKey))
    .toBe(policyDomain);

  await page.getByRole("link", { name: "Assessments", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(
      `/assessments\\?policyDomain=${escapeRegExp(encodeURIComponent(policyDomain))}$`,
      "u",
    ),
  );
  await assertCompactSelectedScope(page, policyDomain);
  await expect(page.locator('[data-screen="assessments"]')).toBeVisible({ timeout: 30_000 });

  await page.getByRole("link", { name: "TLS delivery", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(`/tls\\?policyDomain=${escapeRegExp(encodeURIComponent(policyDomain))}$`, "u"),
  );
  await assertCompactSelectedScope(page, policyDomain);
  await expect(page.locator('[data-screen="tls"]')).toBeVisible({ timeout: 30_000 });

  // A direct visit without a query restores the confirmed scope into the visible URL before data
  // is read, proving persistence beyond navigation-link propagation.
  await page.goto("/reports");
  await expect(page).toHaveURL(
    new RegExp(`/reports\\?policyDomain=${escapeRegExp(encodeURIComponent(policyDomain))}$`, "u"),
  );
  await assertCompactSelectedScope(page, policyDomain);
  await expect(page.locator('[data-screen="reports"]')).toBeVisible({ timeout: 30_000 });

  const encodedDomain = encodeURIComponent(policyDomain);
  await expect.poll(() => apiRequests.length).toBe(14);
  expect(apiRequests.every((request) => request.startsWith("GET "))).toBe(true);
  expect(apiRequests.toSorted()).toEqual(
    [
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      `GET /api/v1/report-surface?policyDomain=${encodedDomain}`,
      `GET /api/v1/report-surface?policyDomain=${encodedDomain}`,
      `GET /api/v1/reports?policyDomain=${encodedDomain}&limit=100`,
      `GET /api/v1/reports?policyDomain=${encodedDomain}&limit=100`,
      "GET /api/v1/source-entities",
      "GET /api/v1/source-entities",
      `GET /api/v1/assessment-surface?policyDomain=${encodedDomain}&rangeDays=30`,
      `GET /api/v1/assessments?policyDomain=${encodedDomain}&limit=100`,
      `GET /api/v1/tls?policyDomain=${encodedDomain}&rangeDays=30`,
    ].toSorted(),
  );
});

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} policyDomain
 */
async function assertCompactSelectedScope(page, policyDomain) {
  const scope = page.locator('[data-domain-scope="compact"]');
  await expect(scope).toBeVisible({ timeout: 30_000 });
  await expect(scope.locator('select[name="policyDomain"]')).toHaveValue(policyDomain);
  await expect(scope.getByText(`Viewing ${policyDomain}.`, { exact: false })).toBeVisible();
  await expect(scope.locator("ul")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Choose a monitored domain" })).toHaveCount(0);
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
