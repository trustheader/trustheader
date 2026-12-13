import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

const syntheticDomain = "synthetic.invalid";

/** @type {readonly { name: string; path: string; endpoint: string }[]} */
const surfaces = [
  {
    name: "Reports",
    path: "/reports",
    endpoint: `/api/v1/report-surface?policyDomain=${encodeURIComponent(syntheticDomain)}`,
  },
  {
    name: "Assessments",
    path: "/assessments",
    endpoint: `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(syntheticDomain)}&rangeDays=30`,
  },
];

for (const theme of themes) {
  for (const surface of surfaces) {
    test(`${surface.name} renders the monitored-domain loading state in ${theme}`, async ({
      page,
    }) => {
      const mutations = await prepareReadOnlyAppearance(page, theme);
      /** @type {(() => void) | undefined} */
      let release;
      const pending = new Promise((resolve) => {
        release = () => resolve(undefined);
      });
      await page.route("**/api/v1/domains", async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        await pending;
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(emptyDomains()),
        });
      });

      try {
        await page.goto(surface.path, { waitUntil: "domcontentloaded" });
        const loading = page.getByRole("status").filter({ hasText: "Loading monitored domains" });
        await expect(loading).toBeVisible();
      } finally {
        release?.();
      }
      expect(mutations, "Synthetic state proof must not write to the service.").toEqual([]);
    });

    test(`${surface.name} renders the domain-scope empty state in ${theme}`, async ({ page }) => {
      const mutations = await prepareReadOnlyAppearance(page, theme);
      await page.route("**/api/v1/domains", (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(emptyDomains()),
        });
      });

      await page.goto(surface.path, { waitUntil: "domcontentloaded" });
      const empty = page.getByRole("status").filter({ hasText: "No monitored domains yet" });
      await expect(empty).toBeVisible();
      await expect(empty.getByRole("heading", { name: "No monitored domains yet" })).toBeVisible();
      await expect(
        empty.getByRole("button", { name: "Add a domain", exact: true }),
      ).toHaveAttribute("href", "/domains/new");
      await expectReadable(empty);
      expect(mutations, "Synthetic state proof must not write to the service.").toEqual([]);
    });

    test(`${surface.name} renders the scoped loading and error states in ${theme}`, async ({
      page,
    }) => {
      const mutations = await prepareReadOnlyAppearance(page, theme);
      /** @type {(() => void) | undefined} */
      let release;
      const pending = new Promise((resolve) => {
        release = () => resolve(undefined);
      });
      await page.route("**/api/v1/domains", (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(ownedDomain()),
        });
      });
      let scopedRequests = 0;
      await page.route(
        (url) => `${url.pathname}${url.search}` === surface.endpoint,
        async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          scopedRequests += 1;
          await pending;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              status: "error",
              error: { message: `Synthetic ${surface.name.toLowerCase()} unavailable state.` },
            }),
          });
        },
      );

      try {
        await page.goto(`${surface.path}?policyDomain=${encodeURIComponent(syntheticDomain)}`, {
          waitUntil: "domcontentloaded",
        });
        await expect(
          page.getByRole("status", { name: "Loading tenant-scoped product data" }),
        ).toBeVisible();
      } finally {
        release?.();
      }

      const expectedError = `Synthetic ${surface.name.toLowerCase()} unavailable state.`;
      const error = page.getByRole("alert").filter({ hasText: expectedError });
      await expect(error).toBeVisible();
      await expect(error).toContainText(expectedError);
      const retry = error.getByRole("button", { name: "Try again to load this view", exact: true });
      await expect(retry).toBeVisible();
      await expect(retry).toHaveText("Try again");
      await expectReadable(error);
      expect(
        scopedRequests,
        `${surface.name} must request its tenant-scoped surface.`,
      ).toBeGreaterThan(0);
      expect(mutations, "Synthetic state proof must not write to the service.").toEqual([]);
    });
  }
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function prepareReadOnlyAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((preference) => {
    localStorage.setItem("trustheader-theme", preference);
  }, theme);

  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    if (route.request().method() === "GET") {
      await route.continue();
      return;
    }
    mutations.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    await route.abort();
  });
  return mutations;
}

function emptyDomains() {
  return { status: "ok", data: { domains: [] } };
}

function ownedDomain() {
  return { status: "ok", data: { domains: [{ domain: syntheticDomain }] } };
}

/** @param {import("@playwright/test").Locator} locator */
async function expectReadable(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
}
