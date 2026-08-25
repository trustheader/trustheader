import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees populated reporter receipt evidence before a stopped-reporting gap", async ({
  page,
}) => {
  // This workflow issues two API GETs: one existing domain-collection request to select an operator
  // domain, then one new reporter-coverage request. It does not hard-code a monitored domain.
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for reporter coverage proof.");
  }

  const coverageResponses = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/reporter-coverage") {
      coverageResponses.push(response.status());
    }
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}/reporters`);
  const section = page.getByRole("region", { name: "Reporters", exact: true });
  await expect(
    section.getByRole("heading", { name: "Reporter coverage", exact: true }),
  ).toBeVisible({
    timeout: 30_000,
  });
  await expect(section.locator("[data-wave24-stub]")).toHaveCount(0);

  // Population precedes the gap assertion. A no-receipts empty state could otherwise make a
  // never-reported statement appear tested while exercising no reporter evidence at all.
  const rows = section.locator("tbody tr");
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  await expect(section.getByText(/^Stopped reporting: no receipt for/u).first()).toBeVisible();
  await expect(
    section.getByRole("heading", { name: "Never-reported reporters", exact: true }),
  ).toBeVisible();
  await expect(
    section.getByText(/cannot identify a specific reporter as never reported/u),
  ).toBeVisible();
  expect(coverageResponses).toEqual([200]);
});
