import { expect, test as baseTest } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { createUsageRequestEvidence } from "./usage-request-evidence.mjs";

const { accessHeaders } = readHarnessEnvironment();
baseTest.use({ extraHTTPHeaders: accessHeaders });

/** @typedef {ReturnType<typeof createUsageRequestEvidence>} UsageRequestEvidence */
/** @typedef {import("@playwright/test").PlaywrightTestArgs & import("@playwright/test").PlaywrightTestOptions} UsageEvidenceBaseTestArgs */
/** @typedef {import("@playwright/test").PlaywrightWorkerArgs & import("@playwright/test").PlaywrightWorkerOptions} UsageEvidenceBaseWorkerArgs */

/**
 * @type {import("@playwright/test").Fixtures<
 *   { evidence: UsageRequestEvidence },
 *   {},
 *   UsageEvidenceBaseTestArgs,
 *   UsageEvidenceBaseWorkerArgs
 * >}
 */
const usageEvidenceFixtures = {
  evidence: async ({ page }, use) => {
    const evidence = createUsageRequestEvidence(page);
    try {
      await use(evidence);
    } finally {
      try {
        await evidence.capture();
      } finally {
        evidence.detach();
      }
    }
  },
};

const test = baseTest.extend(usageEvidenceFixtures);

test("an operator sees measured storage instead of the usage stub", async ({ page, evidence }) => {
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
  await evidence.capture();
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
