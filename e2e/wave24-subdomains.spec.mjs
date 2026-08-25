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

  const inventoryResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname === "/api/v1/subdomains";
  });
  await page.goto(`/domains/${encodeURIComponent(domain)}/subdomains`);
  const response = await inventoryResponse;
  expect(response.status()).toBe(200);
  const inventoryBody = await response.json();
  expect(inventoryBody.status).toBe("ok");
  expect(inventoryBody.data.policyDomain).toBe(domain);
  expect(Array.isArray(inventoryBody.data.inventory)).toBe(true);
  const screen = page.locator('[data-screen="domain-subdomains"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", {
      name: `Subdomains for ${domain}`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);

  const rows = screen.locator("tbody tr");
  if (inventoryBody.data.inventory.length === 0) {
    await expect(
      screen.getByRole("heading", { name: "No subdomains observed", exact: true }),
    ).toBeVisible();
    await expect(screen).toContainText(
      "No report or persisted certificate evidence currently identifies a subdomain.",
    );
  } else {
    // Population comes first so an empty-state explanation cannot vacuously prove coverage.
    await expect.poll(() => rows.count()).toBe(inventoryBody.data.inventory.length);
    await expect
      .poll(() => screen.locator("[data-policy-coverage]").count())
      .toBe(inventoryBody.data.inventory.length);
    await expect(
      screen.getByText("Persisted certificate observations are not a complete CT census", {
        exact: false,
      }),
    ).toBeVisible();
  }
});
