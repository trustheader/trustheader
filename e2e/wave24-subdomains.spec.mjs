import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reaches a populated subdomain inventory with explicit DNS coverage", async ({
  page,
}) => {
  // Two requests: one domain-list request to select tenant data and one inventory request.
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for subdomain inventory proof.");
  }

  const inventoryResponses = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/subdomains") {
      inventoryResponses.push(response.status());
    }
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}/subdomains`);
  const screen = page.locator('[data-screen="domain-subdomains"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", {
      name: `Subdomains for ${domain}`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);

  // Population comes first so an empty-state explanation cannot vacuously prove coverage.
  const rows = screen.locator("tbody tr");
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  await expect
    .poll(() => screen.locator("[data-policy-coverage]").count())
    .toBe(await rows.count());
  await expect(
    screen.getByText("Persisted certificate observations are not a complete CT census", {
      exact: false,
    }),
  ).toBeVisible();
  expect(inventoryResponses).toEqual([200]);
});
