import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reviews changed DNS values and an explicit managed restore boundary", async ({
  page,
}) => {
  // Preflight the domain list and comparisons to select a populated drift row. The workflow then
  // deliberately does not submit a restore against deployed DNS.
  const domain = await monitoredDomainWithUnmanagedDrift(page);

  /** @type {number[]} */
  const comparisonResponses = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/managed-records") {
      comparisonResponses.push(response.status());
    }
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}/managed-records`);
  const screen = page.locator('[data-screen="domain-managed-records"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `Managed records for ${domain}`, exact: true }),
  ).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);

  // A populated unmanaged row is required: an empty state cannot prove the side-by-side copy path.
  const unmanaged = screen.locator('[data-record-key][data-management="unmanaged"]').first();
  await expect(unmanaged).toBeVisible({ timeout: 30_000 });
  await expect(unmanaged.getByRole("heading", { name: "Previous verified value" })).toBeVisible();
  await expect(unmanaged.getByRole("heading", { name: "Current observed value" })).toBeVisible();
  const copyableValues = unmanaged.locator("[data-copy-value]");
  expect(
    await copyableValues.count(),
    "the previous RRset must contain a copyable value",
  ).toBeGreaterThan(0);
  for (const value of await copyableValues.allTextContents()) expect(value.trim()).not.toBe("");
  await expect(
    unmanaged
      .getByRole("region", { name: "Current observed value", exact: true })
      .locator("[data-copy-value]"),
  ).toHaveCount(0);
  await expect(unmanaged.getByRole("button", { name: "Restore known-good value" })).toHaveCount(0);

  const managed = screen.locator('[data-record-key][data-management="managed"]').first();
  if ((await managed.count()) > 0) {
    await expect(
      managed.getByText("Confirm that the current observed value is still shown", { exact: true }),
    ).toBeVisible();
    await expect(
      managed.getByRole("button", { name: "Restore known-good value", exact: true }),
    ).toBeVisible();
  }
  expect(comparisonResponses).toEqual([200]);
});

/** @param {import("@playwright/test").Page} page */
async function monitoredDomainWithUnmanagedDrift(page) {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domains = domainsBody?.data?.domains;
  if (!Array.isArray(domains)) {
    throw new Error("The monitored-domain response was invalid for managed-record proof.");
  }
  for (const candidate of domains) {
    const domain = candidate?.domain;
    if (typeof domain !== "string" || domain === "") continue;
    const recordsResponse = await page.request.get(
      `/api/v1/managed-records?policyDomain=${encodeURIComponent(domain)}`,
      { headers: { accept: "application/json", ...accessHeaders } },
    );
    expect(recordsResponse.ok()).toBe(true);
    const recordsBody = await recordsResponse.json();
    const records = recordsBody?.data?.records;
    if (
      recordsBody?.data?.policyDomain === domain &&
      Array.isArray(records) &&
      records.some(
        (record) =>
          record?.management === "unmanaged" &&
          Array.isArray(record.previous?.values) &&
          record.previous.values.some(
            /** @param {unknown} value */
            (value) => typeof value === "string" && value.trim() !== "",
          ),
      )
    ) {
      return domain;
    }
  }
  throw new Error("No monitored domain has an unmanaged drift row for rollback proof.");
}
