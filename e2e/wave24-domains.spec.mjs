import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const domainSectionLabels = [
  "Setup journey",
  "SPF activity",
  "DKIM keys",
  "Subdomains",
  "Reporters",
  "Dependencies",
  "Non-sending lockdown",
  "MTA-STS effectiveness",
  "Hosted BIMI",
  "Managed records and rollback",
  "Hosted SPF",
  "Authentication probe",
  "Exit and portability",
];

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator moves from a compact domain list to separate detail and add views", async ({
  page,
}) => {
  // Count the four existing domain-management GETs. The dedicated domain-detail browser test
  // also counts the assessment-grade and setup-journey reads.
  /** @type {string[]} */
  const productRequests = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/domains" || url.pathname.startsWith("/api/v1/domains/")) {
      productRequests.push(`${url.pathname}${url.search}`);
    }
    if (url.pathname === "/api/v1/mta-sts/preview") {
      productRequests.push(`${url.pathname}${url.search}`);
    }
  });

  await page.goto("/domains");
  const screen = page.locator('[data-screen="domains"]');
  await expect(
    screen.getByRole("heading", { name: "Monitored domains", exact: true, level: 1 }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(screen.locator('[data-v2-editor="domain-add"]')).toHaveCount(0);

  // Population first: without a real row, neither compact health nor row-to-detail navigation has
  // been exercised and the remainder of this workflow would be a vacuous empty-state pass.
  const rows = screen.locator(
    '[data-v2-list="domains"] [aria-label="Monitored domains table"] tbody tr',
  );
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  const firstRow = rows.first();
  await expect(firstRow.locator("[data-domain-health-chip]")).toBeVisible();
  await firstRow.getByText("Health details", { exact: true }).click();
  await expect(firstRow.locator("[data-domain-health-state]")).toBeVisible();

  const domainLink = firstRow.locator('th[scope="row"] a');
  const domain = (await domainLink.textContent())?.trim() ?? "";
  expect(domain.length).toBeGreaterThan(0);
  const storedPolicy = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/v1/domains/${encodeURIComponent(domain)}/mta-sts`,
  );
  await domainLink.click();
  await expect(page).toHaveURL(new RegExp(`/domains/${encodeURIComponent(domain)}$`, "u"));
  await expect(screen.locator('[data-v2-list="domains"]')).toHaveCount(0);
  await expect(screen.locator('[data-v2-editor="domain-add"]')).toHaveCount(0);

  const tabs = screen.getByRole("navigation", { name: "Domain sections", exact: true });
  await expect(tabs).toBeVisible({ timeout: 30_000 });
  await expect(tabs.getByRole("link")).toHaveText(["Records", ...domainSectionLabels]);
  await expect(tabs.getByRole("link", { name: "Records", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await storedPolicy;
  await page.goto("/domains/new");
  await expect(screen.getByRole("heading", { name: "Add a domain", exact: true })).toBeVisible();
  await expect(screen.locator('[data-v2-editor="domain-add"]')).toBeVisible();
  await expect(screen.locator('[data-v2-list="domains"]')).toHaveCount(0);
  await expect(screen.locator('[data-v2-detail="domains"]')).toHaveCount(0);

  await expect.poll(() => productRequests.length).toBe(4);
  expect(productRequests[0]).toBe("/api/v1/domains");
  expect(productRequests[1]).toBe(`/api/v1/domains/${encodeURIComponent(domain)}`);
  expect(productRequests[2]).toBe(
    `/api/v1/mta-sts/preview?policyDomain=${encodeURIComponent(domain)}`,
  );
  expect(productRequests[3]).toBe(`/api/v1/domains/${encodeURIComponent(domain)}/mta-sts`);
});
