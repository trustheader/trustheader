import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { seededCorpusMarkers } from "./seeded-corpus.manifest.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/**
 * @param {string} consumer
 * @param {string} path
 * @param {number} index
 */
function marker(consumer, path, index) {
  const entry = seededCorpusMarkers.find(
    (candidate) => candidate.consumers.includes(consumer) && candidate.path === path,
  );
  if (entry === undefined) {
    throw new Error(`The seeded corpus no longer declares ${consumer} at ${path}.`);
  }
  const value = entry.markers[index];
  if (typeof value !== "string" || value === "") {
    throw new Error(`The seeded corpus has no marker ${String(index)} for ${consumer} at ${path}.`);
  }
  return value;
}

test("the seeded corpus renders populated lockdown evidence", async ({ page }) => {
  const path = "/api/v1/lockdown?policyDomain=archive.example.invalid";
  const domain = marker("MSS-0259", path, 0);
  const status = marker("MSS-0259", path, 1);
  const record = marker("MSS-0259", path, 2);

  await page.goto(`/domains/${encodeURIComponent(domain)}/lockdown`);
  const screen = page.locator('[data-screen="domain-lockdown"]');
  await expect(
    screen.getByRole("heading", { name: `Lock down ${domain}`, exact: true }),
  ).toBeVisible();

  const records = screen.locator("[data-lockdown-record]");
  await expect.poll(() => records.count()).toBeGreaterThan(0);
  await expect(screen.locator(`[data-lockdown-status="${status}"]`)).toBeVisible();
  await expect(screen.locator(`[data-lockdown-record="${record}"]`)).toBeVisible();
});

test("the seeded corpus renders each declared setup-journey evidence state", async ({ page }) => {
  /** @type {Array<[string, string]>} */
  const cases = [
    ["example.invalid", "complete"],
    ["inactive.example.invalid", "action-needed"],
    ["waiting.example.invalid", "waiting"],
    ["unavailable.example.invalid", "unavailable"],
  ];

  for (const [domain, expectedState] of cases) {
    const path = `/api/v1/setup-journey?policyDomain=${domain}`;
    const markerState = marker("MSS-0262", path, 0);
    expect(markerState).toBe(expectedState);

    await page.goto(`/domains/${encodeURIComponent(domain)}/journey`);
    const screen = page.locator('[data-screen="domain-setup-journey"]');
    const steps = screen.locator("[data-journey-step]");
    await expect.poll(() => steps.count()).toBeGreaterThan(0);
    await expect(screen.locator(`[data-step-state="${markerState}"]`).first()).toBeVisible();
  }
});

test("the seeded corpus renders populated DKIM rotation and delegated-key evidence", async ({
  page,
}) => {
  const path = "/api/v1/dkim-keys?policyDomain=example.invalid";
  const selector = marker("MSS-0266", path, 0);
  const delegation = marker("MSS-0266", path, 1);

  await page.goto("/domains/example.invalid/dkim-keys");
  const screen = page.locator('[data-screen="domain-dkim-keys"]');
  const keys = screen.locator(".domain-dkim-key-card");
  await expect.poll(() => keys.count()).toBeGreaterThan(0);
  await expect(screen.getByText(selector, { exact: true })).toBeVisible();
  await expect(screen).toContainText(delegation);
});

test("the seeded corpus renders populated covered and uncovered subdomain evidence", async ({
  page,
}) => {
  /** @type {Array<[string, string, string, string]>} */
  const cases = [
    [
      "example.invalid",
      "/api/v1/subdomains?policyDomain=example.invalid",
      "billing.example.invalid",
      "certificate-transparency",
    ],
    [
      "uncovered.invalid",
      "/api/v1/subdomains?policyDomain=uncovered.invalid",
      "orphan.uncovered.invalid",
      "uncovered",
    ],
  ];

  for (const [domain, path, expectedName, expectedCoverage] of cases) {
    const name = marker("MSS-0290", path, 0);
    const coverage = marker("MSS-0290", path, 1);
    expect(name).toBe(expectedName);
    expect(coverage).toBe(expectedCoverage);

    await page.goto(`/domains/${encodeURIComponent(domain)}/subdomains`);
    const screen = page.locator('[data-screen="domain-subdomains"]');
    const rows = screen.locator("tbody tr");
    await expect.poll(() => rows.count()).toBeGreaterThan(0);
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    await expect(screen.getByRole("row", { name: new RegExp(escapedName, "u") })).toBeVisible();
    if (coverage === "certificate-transparency") {
      await expect(screen).toContainText("Certificate transparency observation");
    } else {
      await expect(screen.locator(`[data-policy-coverage="${coverage}"]`)).toBeVisible();
    }
  }
});

test("the seeded corpus renders a populated stopped-reporter gap", async ({ page }) => {
  const path = "/api/v1/reporter-coverage?policyDomain=example.invalid";
  const reporter = marker("MSS-0292", path, 0);
  const status = marker("MSS-0292", path, 1);

  await page.goto("/domains/example.invalid/reporters");
  const screen = page.getByRole("region", { name: "Reporters", exact: true });
  const rows = screen.locator("tbody tr");
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  await expect.poll(() => rows.filter({ hasText: reporter }).count()).toBeGreaterThan(0);
  await expect(screen.getByText(new RegExp(status.replace(/-/gu, " "), "iu"))).toBeVisible();
});
