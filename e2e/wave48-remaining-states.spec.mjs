import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

/** @type {readonly { name: string; path: string; patterns: readonly string[]; loading: string; error: string; retry: string | null; busy?: boolean; scoped?: boolean; loadingText?: boolean }[]} */
const surfaces = [
  {
    name: "Sources",
    path: "/sources",
    patterns: ["**/api/v1/source-entities"],
    loading: "Loading tenant-scoped product data",
    error: "Synthetic sources state failure.",
    retry: "Try again to load this view",
    busy: true,
  },
  {
    name: "TLS",
    path: "/tls?policyDomain=synthetic.invalid",
    patterns: ["**/api/v1/tls**"],
    loading: "Loading tenant-scoped product data",
    error: "Synthetic tls state failure.",
    retry: "Try again to load this view",
    busy: true,
    scoped: true,
  },
  {
    name: "Incidents",
    path: "/incidents",
    patterns: ["**/api/v1/incidents"],
    loading: "Loading spoof incidents",
    error: "Synthetic incidents state failure.",
    retry: "Try again",
  },
  {
    name: "Registration",
    path: "/registration",
    patterns: ["**/api/v1/registration"],
    loading: "Loading registration state",
    error: "Registration data is unavailable.",
    retry: "Try again to load registration data",
  },
  {
    name: "Compliance",
    path: "/compliance",
    patterns: ["**/api/v1/compliance-evidence**"],
    loading: "Building compliance evidence…",
    loadingText: true,
    error: "Compliance evidence is unavailable.",
    retry: "Load evidence point",
  },
  {
    name: "Alerts",
    path: "/alerts",
    patterns: [
      "**/api/v1/alerts/rules",
      "**/api/v1/alerts/channels",
      "**/api/v1/alerts/history**",
      "**/api/v1/alerts/digests**",
      "**/api/v1/channel-deliveries**",
    ],
    loading: "Loading alerts and notifications",
    error: "Synthetic alerts state failure.",
    retry: null,
  },
  {
    name: "Scheduled exports",
    path: "/scheduled-exports",
    patterns: ["**/api/v1/scheduled-exports**"],
    loading: "Loading scheduled exports",
    error: "Synthetic scheduled exports state failure.",
    retry: "Try again",
  },
  {
    name: "Rollout",
    path: "/rollout",
    patterns: ["**/api/v1/rollout"],
    loading: "Loading rollout guidance",
    error: "Synthetic rollout state failure.",
    retry: "Try again",
  },
  {
    name: "Relay",
    path: "/relay",
    patterns: ["**/api/v1/relay"],
    loading: "Loading relay credentials",
    error: "Synthetic relay state failure.",
    retry: "Try again to load relay credentials",
  },
  {
    name: "Diagnostics",
    path: "/diagnostics",
    patterns: ["**/api/v1/diagnostics"],
    loading: "Loading pipeline diagnostics",
    error: "Synthetic diagnostics state failure.",
    retry: "Try again",
  },
  {
    name: "Roles",
    path: "/roles",
    patterns: ["**/api/v1/roles"],
    loading: "Loading access roles",
    error: "Synthetic roles state failure.",
    retry: "Try again to load access roles",
  },
  {
    name: "Audit",
    path: "/audit",
    patterns: ["**/api/v1/audit**"],
    loading: "Loading audit events",
    error: "Audit events are unavailable.",
    retry: "Try again",
  },
  {
    name: "Usage",
    path: "/usage",
    patterns: ["**/api/v1/usage"],
    loading: "Loading storage and usage",
    error: "Usage data is unavailable.",
    retry: "Try again to load storage and usage data",
  },
  {
    name: "Retention",
    path: "/retention",
    patterns: ["**/api/v1/retention"],
    loading: "Loading retention policy",
    error: "Retention data is unavailable.",
    retry: "Try again to load retention data",
  },
  {
    name: "Pending changes",
    path: "/pending-changes",
    patterns: ["**/api/v1/pending-changes"],
    loading: "Loading pending changes",
    error: "The protected change queue could not be loaded.",
    retry: "Try again to load pending changes",
  },
];

for (const theme of themes) {
  for (const surface of surfaces) {
    test(`${surface.name} renders a retryable loading-to-error control in ${theme}`, async ({
      page,
    }) => {
      const mutations = await prepareReadOnlyAppearance(page, theme);
      let controlledRequests = 0;
      /** @type {(() => void) | undefined} */
      let release;
      const pending = new Promise((resolve) => {
        release = () => resolve(undefined);
      });

      if (surface.scoped) {
        await page.route("**/api/v1/domains", (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              status: "ok",
              data: { domains: [{ domain: "synthetic.invalid" }] },
            }),
          });
        });
      }
      for (const pattern of surface.patterns) {
        await page.route(pattern, async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          controlledRequests += 1;
          await pending;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ status: "error", error: { message: surface.error } }),
          });
        });
      }

      try {
        await page.goto(surface.path, { waitUntil: "domcontentloaded" });
        const loading = surface.loadingText
          ? page.getByRole("status").filter({ hasText: surface.loading })
          : page.getByRole("status", { name: surface.loading });
        await expect(loading).toBeVisible();
        if (surface.busy === true) await expect(loading).toHaveAttribute("aria-busy", "true");
      } finally {
        release?.();
      }

      const error = page.getByRole("alert").filter({ hasText: surface.error }).first();
      await expect(error).toBeVisible();
      // The shared instrument measures descendants; Compliance's alert is itself a paragraph.
      await expectReadable(surface.name === "Compliance" ? error.locator("..") : error);
      expect(
        controlledRequests,
        `${surface.name} must issue its inspected GET control.`,
      ).toBeGreaterThan(0);

      if (surface.retry !== null) {
        const beforeRetry = controlledRequests;
        await page.getByRole("button", { name: surface.retry, exact: true }).click();
        await expect.poll(() => controlledRequests).toBeGreaterThan(beforeRetry);
        await expect(error).toBeVisible();
      }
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

/** @param {import("@playwright/test").Locator} locator */
async function expectReadable(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
}
