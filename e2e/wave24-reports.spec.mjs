import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { monitoredDomainWithEvidence } from "./populated-domain.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator scans compact report rows and expands detail only when needed", async ({
  page,
}) => {
  // Select a domain with enough retained evidence before tracking the route's four GETs. This
  // proof does not hard-code a monitored domain or treat an honest empty state as populated.
  const domain = await monitoredDomainWithEvidence(page, { minimumReports: 2 });

  /** @type {string[]} */
  const apiGets = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname.startsWith("/api/v1/")) {
      apiGets.push(`${url.pathname}:${String(response.status())}`);
    }
  });

  await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`);
  const browser = page.getByRole("region", { name: "Report browser", exact: true });
  await expect(browser).toBeVisible({ timeout: 30_000 });
  await expect(
    browser.locator("[data-wave24-stub]"),
    "the real surface must replace scaffolding",
  ).toHaveCount(0);
  const rows = browser.locator("tbody tr[data-report-row]");
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(2);
  await expect(browser.getByText("Analytics Engine is append-only", { exact: false })).toHaveCount(
    1,
  );
  await expect(
    browser.getByRole("button", { name: "Receipt evidence", exact: true }).first(),
  ).toBeVisible();

  const details = browser.locator("tbody tr[data-report-row] + tr details").first();
  await expect(details).not.toHaveAttribute("open", "");
  await details.locator("summary").click();
  await expect(details).toHaveAttribute("open", "");
  expect(apiGets.sort()).toEqual(
    [
      "/api/v1/domains:200",
      "/api/v1/report-surface:200",
      "/api/v1/reports:200",
      "/api/v1/source-entities:200",
    ].sort(),
  );
});
