import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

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
  const domainsBody = await domainsResponse.json();
  const policyDomain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof policyDomain !== "string" || policyDomain === "") {
    throw new Error("A monitored domain is required for forwarded-mail proof.");
  }

  await page.goto(`/reports?policyDomain=${encodeURIComponent(policyDomain)}`);
  const reportTriage = page.locator('[data-forwarded-mail-triage=""]');
  await expect(reportTriage).toBeVisible({ timeout: 30_000 });

  // Population first: generic SPF guidance or an empty explanation cannot satisfy this workflow.
  const forwardedArticle = reportTriage.locator(
    'article[data-forwarded-mail-source]:has([data-forwarded-mail-kind="benign-forwarding"])',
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
  expect(sourceHref).toMatch(/^\/sources\/[^/]+$/u);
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

  // Measured integrated request set: seven authenticated GETs. The cache-backed source drilldown
  // uses the retained source-detail response for this proof, so no separate observations GET is
  // emitted. The former eight-request budget was stale.
  await expect.poll(() => requests.length).toBe(7);
  expect([...requests].sort()).toEqual(
    [
      "/api/v1/domains",
      "/api/v1/domains",
      `/api/v1/report-surface?policyDomain=${encodeURIComponent(policyDomain)}`,
      `/api/v1/reports?policyDomain=${encodeURIComponent(policyDomain)}&limit=100`,
      "/api/v1/source-entities",
      "/api/v1/source-entities",
      sourceHref.replace("/sources/", "/api/v1/sources/"),
    ].sort(),
  );
});
