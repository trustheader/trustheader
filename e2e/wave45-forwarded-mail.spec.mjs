import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const policyDomain = requiredValue("WAVE45_PRODUCTION_DOMAIN");
const sourceIp = requiredSourceIp();

test.use({ extraHTTPHeaders: accessHeaders });

test("genuine forwarded mail guidance renders in triage and source drilldown", async ({ page }) => {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const configuredDomain = domainsBody?.data?.domains?.find(
    /** @param {{ domain?: string }} domain */
    (domain) => typeof domain?.domain === "string" && domain.domain.toLowerCase() === policyDomain,
  )?.domain;
  expect(configuredDomain).toBeTruthy();

  await page.goto(`/reports?policyDomain=${encodeURIComponent(configuredDomain)}`);
  const triage = page.locator('[data-forwarded-mail-triage=""]');
  await expect(triage).toBeVisible({ timeout: 30_000 });

  const article = triage.locator(
    `article[data-forwarded-mail-source="${sourceIp}"]:has([data-forwarded-mail-kind="benign-forwarding"])`,
  );
  await expect(article).toHaveCount(1);
  await assertGuidance(article.locator('[data-forwarded-mail-explanation=""]'));

  const sourceLink = article.getByRole("link", { name: /.+/u }).first();
  expect(await sourceLink.getAttribute("href")).toBe(`/sources/${encodeURIComponent(sourceIp)}`);
  await sourceLink.click();
  await expect(page).toHaveURL(/\/sources\/[^/]+$/u);

  const drilldown = page.locator('[data-screen="sources"]');
  await expect(drilldown).toBeVisible({ timeout: 30_000 });
  await assertGuidance(drilldown.locator('[data-forwarded-mail-explanation=""]'));
  await expect(drilldown.getByText("How the three cases differ", { exact: true })).toBeVisible();

  const origins = drilldown.locator("[data-report-inclusion-origin]");
  await expect.poll(() => origins.count()).toBeGreaterThan(0);
  await expect(
    drilldown.locator('[data-report-inclusion-origin="authentically-included"]'),
  ).toHaveCount(2);
  await expect(drilldown.locator('[data-report-inclusion-origin="unassessed"]')).toHaveCount(1);
  await expect(drilldown.locator('[data-report-inclusion-origin="operator-included"]')).toHaveCount(
    0,
  );
});

/** @param {import("@playwright/test").Locator} explanation */
async function assertGuidance(explanation) {
  await expect(explanation).toBeVisible();
  await expect(
    explanation.getByRole("heading", { name: "Why SPF fails after forwarding" }),
  ).toBeVisible();
  await expect(
    explanation.getByRole("heading", { name: "Evidence behind this classification" }),
  ).toBeVisible();
  await expect(explanation.getByRole("heading", { name: "What to do" })).toBeVisible();
}

/** @param {string} name */
function requiredValue(name) {
  const value = process.env[name]?.trim().toLowerCase().replace(/\.$/u, "");
  if (value === undefined || value === "" || !value.includes(".")) {
    throw new Error(`${name} must select the production policy domain at runtime.`);
  }
  return value;
}

function requiredSourceIp() {
  const value = process.env.WAVE45_AUTHENTIC_SOURCE_IP?.trim();
  if (value === undefined || value === "" || !/^[0-9a-f:.]+$/iu.test(value)) {
    throw new Error(
      "WAVE45_AUTHENTIC_SOURCE_IP must select a genuine production source at runtime.",
    );
  }
  return value;
}
