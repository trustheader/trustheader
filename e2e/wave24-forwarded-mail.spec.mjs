import process from "node:process";
import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const policyDomain = requiredFixtureDomain();
const forwardSourceIp = requiredSourceIp("WAVE31_FORWARD_SOURCE_IP");

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator gets evidence-led forwarded-mail guidance where the failure is encountered", async ({
  page,
}) => {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/api/v1/")) {
      requests.push(`${url.pathname}${url.search}`);
    }
  });

  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  requests.push("/api/v1/domains");
  /** @type {{ data?: { domains?: Array<{ domain?: string }> } }} */
  const domainsBody = await domainsResponse.json();
  const configuredDomain = domainsBody?.data?.domains?.find(
    (domain) => typeof domain?.domain === "string" && domain.domain.toLowerCase() === policyDomain,
  )?.domain;
  if (typeof configuredDomain !== "string" || configuredDomain === "") {
    throw new Error("The configured Wave 29 fixture domain is required for forwarded-mail proof.");
  }

  await page.goto(`/reports?policyDomain=${encodeURIComponent(configuredDomain)}`);
  const reportTriage = page.locator('[data-forwarded-mail-triage=""]');
  await expect(reportTriage).toBeVisible({ timeout: 30_000 });

  // Population first: generic SPF guidance or an empty explanation cannot satisfy this workflow.
  const forwardedArticle = reportTriage.locator(
    `article[data-forwarded-mail-source="${forwardSourceIp}"]:has([data-forwarded-mail-kind="benign-forwarding"])`,
  );
  await expect(forwardedArticle).toHaveCount(1);
  const selected = forwardedArticle.locator('[data-forwarded-mail-explanation=""]');
  await expect(
    selected.getByRole("heading", { name: "Why SPF fails after forwarding" }),
  ).toBeVisible();
  await expect(
    selected.getByRole("heading", { name: "Evidence behind this classification" }),
  ).toBeVisible();
  await expect(selected.getByRole("heading", { name: "What to do" })).toBeVisible();

  const sourceLink = forwardedArticle.getByRole("link", { name: /.+/u }).first();
  const sourceHref = await sourceLink.getAttribute("href");
  expect(sourceHref).toBe(`/sources/${encodeURIComponent(forwardSourceIp)}`);
  if (sourceHref === null) throw new Error("The forwarded source link is missing its target.");
  await sourceLink.click();
  await expect(page).toHaveURL(/\/sources\/[^/]+$/u);

  const drilldown = page.locator('[data-screen="sources"]');
  await expect(drilldown).toBeVisible({ timeout: 30_000 });
  const sourceExplanation = drilldown.locator('[data-forwarded-mail-explanation=""]');
  await expect(sourceExplanation).toBeVisible();
  await expect(
    sourceExplanation.getByRole("heading", { name: "Why SPF fails after forwarding" }),
  ).toBeVisible();
  await expect(
    sourceExplanation.getByText("How the three cases differ", { exact: true }),
  ).toBeVisible();

  // The Wave 31 population is admitted by an operator override. Keep that provenance explicit:
  // operator inclusion creates usable analytics evidence, but it is not receipt authenticity.
  const originCells = drilldown.locator("[data-report-inclusion-origin]");
  await expect.poll(() => originCells.count()).toBeGreaterThan(0);
  const originCount = await originCells.count();
  await expect(drilldown.locator('[data-report-inclusion-origin="operator-included"]')).toHaveCount(
    originCount,
  );
  await expect(
    drilldown.locator('[data-report-inclusion-origin="authentically-included"]'),
  ).toHaveCount(0);

  // Measured integrated request set: seven authenticated GETs. The cache-backed source drilldown
  // uses the retained source-detail response for this proof, so no separate observations GET is
  // emitted. The former eight-request budget was stale.
  await expect.poll(() => requests.length).toBe(7);
  expect([...requests].sort()).toEqual(
    [
      "/api/v1/domains",
      "/api/v1/domains",
      `/api/v1/report-surface?policyDomain=${encodeURIComponent(configuredDomain)}`,
      `/api/v1/reports?policyDomain=${encodeURIComponent(configuredDomain)}&limit=100`,
      "/api/v1/source-entities",
      "/api/v1/source-entities",
      sourceHref.replace("/sources/", "/api/v1/sources/"),
    ].sort(),
  );
});

function requiredFixtureDomain() {
  const value = process.env.WAVE31_FIXTURE_DOMAIN?.trim().toLowerCase().replace(/\.$/u, "");
  if (
    value === undefined ||
    !value.includes(".") ||
    !value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label))
  ) {
    throw new Error("WAVE31_FIXTURE_DOMAIN must select the root-controlled fixture DNS domain.");
  }
  return value;
}

/** @param {string} name */
function requiredSourceIp(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "" || !/^[0-9a-f:.]+$/iu.test(value)) {
    throw new Error(`${name} must select a Wave 31 operator-included source IP at runtime.`);
  }
  return value;
}
