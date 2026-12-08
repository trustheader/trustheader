import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reviews changed DNS values and an explicit managed restore boundary", async ({
  page,
}) => {
  // Preflight the domain list and comparisons to select a populated drift row. The workflow then
  // deliberately does not submit a restore against deployed DNS.
  const fixture = await monitoredDomainWithManagedRestoreBoundary(page);
  const { domain } = fixture;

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
  const unmanaged = recordRow(screen, fixture.unmanagedKey);
  await expect(unmanaged).toBeVisible({ timeout: 30_000 });
  await expect(unmanaged.getByRole("heading", { name: "Previous verified value" })).toBeVisible();
  await expect(unmanaged.getByRole("heading", { name: "Current observed value" })).toBeVisible();
  for (const name of ["Previous verified value", "Current observed value"]) {
    const side = unmanaged.getByRole("region", { name, exact: true });
    const values = side.locator("[data-copy-value]");
    expect(await values.count(), `${name} must contain a copyable value`).toBeGreaterThan(0);
    for (const value of await values.allTextContents()) {
      expect(value.trim()).not.toBe("");
      await expect(
        side.getByRole("button", { name: `Copy ${name.toLowerCase()}: ${value}`, exact: true }),
      ).toBeVisible();
    }
  }
  await expect(unmanaged.getByRole("button", { name: "Restore known-good value" })).toHaveCount(0);

  const managed = recordRow(screen, fixture.restorableManagedKey);
  await expect(
    managed.getByText("Confirm that the current observed value is still shown", { exact: true }),
  ).toBeVisible();
  await expect(
    managed.getByRole("button", { name: "Restore known-good value", exact: true }),
  ).toBeVisible();

  const ineligibleManaged = recordRow(screen, fixture.ineligibleManagedKey);
  await expect(ineligibleManaged).toHaveAttribute("data-management", "managed");
  await expect(
    ineligibleManaged.getByText("Confirm that the current observed value is still shown"),
  ).toHaveCount(0);
  await expect(
    ineligibleManaged.getByRole("button", { name: "Restore known-good value" }),
  ).toHaveCount(0);
  expect(comparisonResponses).toEqual([200]);
});

/** @param {import("@playwright/test").Page} page */
async function monitoredDomainWithManagedRestoreBoundary(page) {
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
    if (recordsBody?.data?.policyDomain !== domain || !Array.isArray(records)) continue;
    const unmanaged = records.find(
      (record) =>
        record?.management === "unmanaged" &&
        [record.previous, record.current].every(
          (side) =>
            side?.state === "present" &&
            Array.isArray(side.values) &&
            side.values.some(
              /** @param {unknown} value */
              (value) => typeof value === "string" && value.trim() !== "",
            ),
        ),
    );
    const restorableManaged = records.find(
      (record) => record?.management === "managed" && record.restore?.available === true,
    );
    const ineligibleManaged = records.find(
      (record) => record?.management === "managed" && record.restore?.available === false,
    );
    if (
      typeof unmanaged?.recordKey === "string" &&
      typeof restorableManaged?.recordKey === "string" &&
      typeof ineligibleManaged?.recordKey === "string"
    )
      return {
        domain,
        unmanagedKey: unmanaged.recordKey,
        restorableManagedKey: restorableManaged.recordKey,
        ineligibleManagedKey: ineligibleManaged.recordKey,
      };
  }
  throw new Error(
    "No monitored domain has the eligible, ineligible, and unmanaged rows required for rollback proof.",
  );
}

/** @param {import("@playwright/test").Locator} screen @param {string} key */
function recordRow(screen, key) {
  return screen.locator(`[data-record-key="${cssAttributeValue(key)}"]`);
}

/** @param {string} value */
function cssAttributeValue(value) {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
