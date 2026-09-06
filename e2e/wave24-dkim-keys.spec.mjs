import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reaches stored DKIM key history for a monitored domain", async ({ page }) => {
  const policyDomain = await firstMonitoredDomain(page);
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/dkim-keys") {
      requests.push(`${url.pathname}${url.search}`);
    }
  });

  const historyResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname === "/api/v1/dkim-keys";
  });
  await page.goto(`/domains/${encodeURIComponent(policyDomain)}/dkim-keys`);
  const historyBody = await (await historyResponse).json();
  expect(historyBody.status).toBe("ok");
  expect(Array.isArray(historyBody.data.keys)).toBe(true);

  const screen = page.locator('[data-screen="domain-dkim-keys"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `DKIM keys for ${policyDomain}` }),
  ).toBeVisible();
  await expect(
    screen.getByRole("heading", { name: "Rotate without a delivery gap" }),
  ).toBeVisible();

  if (historyBody.data.keys.length === 0) {
    await expect(
      screen.getByRole("heading", { name: "No DKIM key observations yet", exact: true }),
    ).toBeVisible();
  } else {
    const cards = screen.locator('[data-v2-list-items="dkim-keys"] > [data-v2-list-item]');
    await expect.poll(() => cards.count()).toBe(historyBody.data.keys.length);
    for (const key of historyBody.data.keys) {
      await expect(cards.getByText(key.selector, { exact: true })).toBeVisible();
    }
  }

  // This section adds exactly one request: its tenant-scoped snapshot-history read.
  await expect
    .poll(() => requests)
    .toEqual([`/api/v1/dkim-keys?policyDomain=${encodeURIComponent(policyDomain)}`]);
});

/** @param {import("@playwright/test").Page} page */
async function firstMonitoredDomain(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domain = body?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("The live tenant has no monitored domain for DKIM key history proof.");
  }
  return domain;
}
