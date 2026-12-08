import { expect } from "@playwright/test";

import { navigateToAppReadyState, renderAppReadyState } from "./app-ready.mjs";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { test } from "./release-smoke-fixture.mjs";

test("authenticated application root reaches its browser-observed ready state", async ({
  smokePage,
}) => {
  const response = await renderAppReadyState(smokePage);

  expect(response).not.toBeNull();
  expect(response?.ok()).toBe(true);
});

test("every mounted authenticated route reaches its named live-data screen", async ({
  page,
  releaseReadOnly,
}) => {
  if (releaseReadOnly) throw new Error("The live route sweep is not a release smoke test.");
  test.setTimeout(120_000);
  const policyDomain = await firstMonitoredDomain(page);
  const surfaces = [
    ["/", "overview"],
    ["/domains", "domains"],
    [`/reports?policyDomain=${encodeURIComponent(policyDomain)}`, "reports"],
    [`/assessments?policyDomain=${encodeURIComponent(policyDomain)}`, "assessments"],
    ["/sources", "sources"],
    [`/tls?policyDomain=${encodeURIComponent(policyDomain)}`, "tls"],
    ["/alerts", "alerts"],
    ["/rollout", "rollout"],
    ["/diagnostics", "diagnostics"],
    ["/data-export", "bulk-export"],
  ];

  for (const [path, screen] of surfaces) {
    // The route sweep shares one 100-request/60-second application identity.
    // Reset the fixed window before the final route instead of treating an
    // admission denial as a missing screen.
    if (screen === "bulk-export") await page.waitForTimeout(62_000);
    const response = await navigateToAppReadyState(page, path);
    expect(response).not.toBeNull();
    expect(response?.ok()).toBe(true);
    await expect(page.locator(`[data-screen="${screen}"]`)).toBeVisible();
  }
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
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("The live domain inventory response is malformed.");
  }
  const data = /** @type {{ domains?: unknown }} */ (/** @type {{ data?: unknown }} */ (body).data);
  if (data === null || typeof data !== "object" || !Array.isArray(data.domains)) {
    throw new Error("The live domain inventory response is malformed.");
  }
  const domain = data.domains[0];
  if (
    domain === null ||
    typeof domain !== "object" ||
    Array.isArray(domain) ||
    typeof domain.domain !== "string" ||
    domain.domain === ""
  ) {
    throw new Error("The live tenant has no monitored domain for screen proof.");
  }
  return domain.domain;
}
