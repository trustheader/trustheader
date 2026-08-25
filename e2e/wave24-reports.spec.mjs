import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator scans compact report rows and expands detail only when needed", async ({
  page,
}) => {
  // Five API GETs: one direct domain selection plus the route's domains, report-surface,
  // report-index, and named-source requests. This proof does not hard-code a monitored domain.
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for compact report-row proof.");
  }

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
  await expect(browser.locator(".report-row-actions .button-secondary").first()).toBeVisible();

  const details = browser.locator("details.report-row-detail").first();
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
