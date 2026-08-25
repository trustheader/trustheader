import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reaches dependency state with honest scheduled-check provenance", async ({
  page,
}) => {
  const policyDomain = await firstMonitoredDomain(page);
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/dependencies") {
      requests.push(`${url.pathname}${url.search}`);
    }
  });

  await page.goto(`/domains/${encodeURIComponent(policyDomain)}/dependencies`);

  const screen = page.locator('[data-screen="domain-dependencies"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `Dependencies for ${policyDomain}` }),
  ).toBeVisible();
  const populated = screen.locator('[data-dependency-populated="true"]');
  await expect(populated).toBeVisible();
  await expect(populated).toContainText("Last checked");
  if (policyDomain === "example.invalid") {
    await expect(populated).toContainText("SEED-DEPENDENCY-HARD-FAILURE");
    await expect(populated).toContainText("Failure needs action");
  }

  // This section adds exactly one request: its tenant-scoped stored dependency-state read.
  await expect
    .poll(() => requests)
    .toEqual([`/api/v1/dependencies?policyDomain=${encodeURIComponent(policyDomain)}`]);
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
    throw new Error("The live tenant has no monitored domain for dependency-state proof.");
  }
  return domain;
}
