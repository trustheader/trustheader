import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reaches dependency state with honest scheduled-check provenance", async ({
  page,
}) => {
  const policyDomain = await monitoredDomainWithDependencies(page);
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
async function monitoredDomainWithDependencies(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domains = body?.data?.domains;
  if (!Array.isArray(domains)) {
    throw new Error("The monitored-domain response was invalid for dependency-state proof.");
  }
  for (const candidate of domains) {
    const domain = candidate?.domain;
    if (typeof domain !== "string" || domain === "") continue;
    const dependencyResponse = await page.request.get(
      `/api/v1/dependencies?policyDomain=${encodeURIComponent(domain)}`,
      { headers: { accept: "application/json", ...accessHeaders } },
    );
    expect(dependencyResponse.ok()).toBe(true);
    const dependencyBody = await dependencyResponse.json();
    if (
      dependencyBody?.data?.policyDomain === domain &&
      Array.isArray(dependencyBody?.data?.dependencies) &&
      dependencyBody.data.dependencies.length > 0
    ) {
      return domain;
    }
  }
  throw new Error("No monitored domain has populated dependency state for deployed-person proof.");
}
