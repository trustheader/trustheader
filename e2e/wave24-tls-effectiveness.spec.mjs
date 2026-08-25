import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator correlates a served MTA-STS policy with populated TLS-RPT evidence", async ({
  page,
}) => {
  // Three GETs are deliberate: one existing domain-list read to select tenant data, one direct
  // seeded-marker read, then exactly one policy-effectiveness read made by the domain section.
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for MTA-STS effectiveness proof.");
  }
  const seededEvidence = await page.request.get(
    `/api/v1/tls-policy-effectiveness?policyDomain=${encodeURIComponent(domain)}`,
    { headers: { accept: "application/json" } },
  );
  expect(seededEvidence.ok()).toBe(true);
  expect(JSON.stringify(await seededEvidence.json())).toContain("sts-policy-fetch-error");

  /** @type {string[]} */
  const effectivenessResponses = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (
      response.request().method() === "GET" &&
      url.pathname === "/api/v1/tls-policy-effectiveness"
    ) {
      effectivenessResponses.push(`${response.status()}:${url.search}`);
    }
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}/tls-policy`);
  const screen = page.locator('[data-screen="domain-tls-policy"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `MTA-STS effectiveness for ${domain}`, exact: true }),
  ).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);

  // Population precedes semantic assertions so an empty or unknown state cannot pass vacuously.
  const policyRows = screen
    .getByRole("region", {
      name: "Served MTA-STS policy versions",
    })
    .locator("tbody tr");
  const periodRows = screen
    .getByRole("region", {
      name: "TLS report policy correlation",
    })
    .locator("tbody tr");
  await expect.poll(() => policyRows.count()).toBeGreaterThan(0);
  await expect.poll(() => periodRows.count()).toBeGreaterThan(0);
  const seededPolicy = policyRows.filter({ hasText: "SeedTestingB" });
  await expect(seededPolicy).toHaveCount(1);
  await expect(screen.locator('[data-policy-evidence="available"]')).toBeVisible();
  await expect(
    screen.getByText("MTA-STS policy-attributable failures", { exact: true }),
  ).toBeVisible();
  await expect(screen.getByText("Unrelated policy-family failures", { exact: true })).toBeVisible();
  await expect(periodRows.first()).toContainText(/\((?:Testing|Enforce|None)\)/u);

  expect(effectivenessResponses).toEqual([`200:?policyDomain=${encodeURIComponent(domain)}`]);
});
