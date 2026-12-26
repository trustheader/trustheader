import { expect, test } from "@playwright/test";
import { URL } from "node:url";

import { navigateToAppReadyState } from "./app-ready.mjs";
import { readHarnessEnvironment } from "./harness-environment.mjs";

const chartAssetPath = /\/assets\/(?:chart|echarts)-[^/]+\.js$/u;

test("the assessment route loads its split chart chunks and renders a nonblank chart", async ({
  page,
}) => {
  const policyDomain = await firstMonitoredDomain(page);
  /** @type {import('@playwright/test').Response[]} */
  const chartAssetResponses = [];

  page.on("response", (response) => {
    if (chartAssetPath.test(new URL(response.url()).pathname)) {
      chartAssetResponses.push(response);
    }
  });

  const assessmentResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname === "/api/v1/assessment-surface";
  });
  const navigationResponse = await navigateToAppReadyState(
    page,
    `/assessments?policyDomain=${encodeURIComponent(policyDomain)}`,
  );
  const assessmentResponse = await assessmentResponsePromise;

  expect(navigationResponse).not.toBeNull();
  expect(navigationResponse?.ok()).toBe(true);
  expect(assessmentResponse.ok()).toBe(true);
  expect(await responseCarriesComplianceTrend(assessmentResponse)).toBe(true);

  const chart = page.locator('.compliance-trend-chart[aria-label="Compliance trend chart"]');
  await expect(chart).toBeVisible();
  await expect(chart).not.toHaveAttribute("aria-busy", "true");

  const chartMount = chart.locator('[role="img"]').first();
  await expect(chartMount).toHaveAttribute("aria-label", /This is a chart/u);

  const renderedSvg = chartMount.locator("svg").first();
  await expect(renderedSvg).toBeVisible();
  expect(await renderedSvg.evaluate((svg) => svg.getElementsByTagName("*").length)).toBeGreaterThan(
    0,
  );

  const chartModuleLoaded = chartAssetResponses.some((response) =>
    /\/assets\/chart-[^/]+\.js$/u.test(new URL(response.url()).pathname),
  );
  const chartRendererLoaded = chartAssetResponses.some((response) =>
    /\/assets\/echarts-[^/]+\.js$/u.test(new URL(response.url()).pathname),
  );
  expect(chartModuleLoaded).toBe(true);
  expect(chartRendererLoaded).toBe(true);
  expect(chartAssetResponses.every((response) => response.ok())).toBe(true);
});

/** @param {import('@playwright/test').Page} page */
async function firstMonitoredDomain(page) {
  const environment = readHarnessEnvironment();
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...environment.accessHeaders },
  });
  expect(response.ok()).toBe(true);

  /** @type {unknown} */
  const body = await response.json();
  if (!isRecord(body) || !isRecord(body.data)) {
    throw new Error("The live domain inventory response is malformed.");
  }
  const domains = body.data.domains;
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error("The live tenant has no monitored domain for chart proof.");
  }
  const first = domains[0];
  if (!isRecord(first) || typeof first.domain !== "string") {
    throw new Error("The live domain inventory response is malformed.");
  }
  return first.domain;
}

/** @param {import('@playwright/test').Response} response */
async function responseCarriesComplianceTrend(response) {
  /** @type {unknown} */
  const body = await response.json();
  return (
    isRecord(body) &&
    body.status === "ok" &&
    isRecord(body.data) &&
    isRecord(body.data.complianceTrend) &&
    Array.isArray(body.data.complianceTrend.points)
  );
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
