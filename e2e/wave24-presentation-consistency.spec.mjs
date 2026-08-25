import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("operator surfaces share explicit presentation contracts", async ({ context, page }) => {
  /** @type {string[]} */
  const apiRequests = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) {
      apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
    }
  });

  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A populated monitored domain is required for presentation proof.");
  }
  const encodedDomain = encodeURIComponent(domain);

  await page.goto(`/reports?policyDomain=${encodedDomain}`);
  const reports = page.locator('[data-screen="reports"]');
  await expect(reports).toBeVisible({ timeout: 30_000 });
  const unresolvedLabel = await reports
    .locator('[data-stat="unresolved"] .stat-card-label')
    .innerText();
  const fileInputMetrics = await reports.locator('input[type="file"]').evaluate((input) => {
    const control = getComputedStyle(input);
    const selectorButton = getComputedStyle(input, "::file-selector-button");
    return {
      borderRadius: control.borderRadius,
      borderStyle: control.borderStyle,
      padding: control.padding,
      selectorBackground: selectorButton.backgroundColor,
      selectorBorderRadius: selectorButton.borderRadius,
    };
  });
  const nativeControlMetrics = await reports
    .locator('input:not([type="hidden"]), select, textarea')
    .evaluateAll((controls) =>
      controls
        .filter((control) => control.getClientRects().length > 0)
        .map((control) => {
          const style = getComputedStyle(control);
          return {
            borderRadius: style.borderRadius,
            borderStyle: style.borderStyle,
            minHeight: Number.parseFloat(style.minHeight),
          };
        }),
    );
  const reportActions = reports.locator(".report-row-actions .button-secondary");
  const reportActionCount = await reportActions.count();
  const actionDecoration =
    reportActionCount === 0
      ? null
      : await reportActions.first().evaluate((node) => getComputedStyle(node).textDecorationLine);

  await page.goto(`/assessments?policyDomain=${encodedDomain}`);
  const assessment = page.locator('[data-screen="assessments"]');
  await expect(assessment).toBeVisible({ timeout: 30_000 });
  const score = assessment.locator('[data-presentation="rounded-score"]');
  const scoreCount = await score.count();
  const scoreText = scoreCount === 0 ? null : (await score.innerText()).trim();

  await page.goto("/");
  const overview = page.locator('[data-screen="overview"]');
  await expect(overview).toBeVisible({ timeout: 30_000 });
  const timestamp = overview.locator('time[data-presentation="timestamp"]').first();
  await expect(timestamp).toBeVisible({ timeout: 30_000 });
  const timestampCount = await timestamp.count();
  const timestampText = timestampCount === 0 ? null : (await timestamp.innerText()).trim();

  await expect.poll(() => apiRequests.length).toBe(8);
  expect(apiRequests.every((request) => request.startsWith("GET "))).toBe(true);
  expect(apiRequests.toSorted()).toEqual(
    [
      "GET /api/v1/domains",
      `GET /api/v1/report-surface?policyDomain=${encodedDomain}`,
      `GET /api/v1/reports?policyDomain=${encodedDomain}&limit=100`,
      "GET /api/v1/source-entities",
      "GET /api/v1/domains",
      `GET /api/v1/assessment-surface?policyDomain=${encodedDomain}&rangeDays=30`,
      `GET /api/v1/assessments?policyDomain=${encodedDomain}&limit=100`,
      "GET /api/v1/overview",
    ].toSorted(),
  );

  expect(unresolvedLabel).toBe("Unresolved report items");
  expect(fileInputMetrics.borderStyle).not.toBe("none");
  expect(fileInputMetrics.borderRadius).not.toBe("0px");
  expect(fileInputMetrics.padding).not.toBe("0px");
  expect(fileInputMetrics.selectorBackground).not.toBe("rgba(0, 0, 0, 0)");
  expect(fileInputMetrics.selectorBorderRadius).not.toBe("0px");
  expect(nativeControlMetrics.length, "visible report controls").toBeGreaterThan(0);
  for (const control of nativeControlMetrics) {
    expect(control.borderStyle).not.toBe("none");
    expect(control.borderRadius).not.toBe("0px");
    expect(control.minHeight).toBeGreaterThan(0);
  }
  expect(reportActionCount, "standard secondary report actions").toBeGreaterThan(0);
  expect(actionDecoration).toBe("none");
  expect(scoreCount, "one rounded assessment score marker").toBeGreaterThan(0);
  expect(scoreText).toMatch(/^\d+$/u);
  expect(timestampCount, "one timestamp presentation marker").toBeGreaterThan(0);
  expect(timestampText).toMatch(/^\d{2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC$/u);
});
