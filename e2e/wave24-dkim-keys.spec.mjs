import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reaches stored DKIM key history for a monitored domain", async ({ page }) => {
  const policyDomain = await firstMonitoredDomain(page);
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (["/api/v1/dkim-keys", "/api/v1/assessment-surface"].includes(url.pathname)) {
      requests.push(`${request.method()} ${url.pathname}${url.search}`);
    }
  });

  const historyResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      `${url.pathname}${url.search}` ===
        `/api/v1/dkim-keys?policyDomain=${encodeURIComponent(policyDomain)}`
    );
  });
  const provenanceResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      `${url.pathname}${url.search}` ===
        `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=30`
    );
  });
  await page.goto(`/domains/${encodeURIComponent(policyDomain)}/dkim-keys`);
  const [history, provenance] = await Promise.all([historyResponse, provenanceResponse]);
  expect(history.ok()).toBe(true);
  expect(provenance.ok()).toBe(true);
  const historyBody = await history.json();
  const provenanceBody = await provenance.json();
  expect(historyBody.status).toBe("ok");
  expect(Array.isArray(historyBody.data?.keys)).toBe(true);
  expect(provenanceBody.status).toBe("ok");
  /** @type {{policyDomain: string, selectors: {selector: string, discoverySources: string[], dnsState: string, snapshotEvidence: {selector: string, firstObservedAt: string | null} | null}[]}} */
  const health = provenanceBody.data?.selectorHealth;
  expect(health?.policyDomain).toBe(policyDomain);
  expect(Array.isArray(health?.selectors)).toBe(true);

  // Public evidence contract: discovery from mail/operator intent or a retained
  // record is evidence; an unsuccessful catalogue guess alone is not a key.
  // Validate the join before classifying, so missing provenance cannot pass as empty.
  for (const selector of health.selectors) {
    expect(typeof selector.selector).toBe("string");
    expect(selector.selector.length).toBeGreaterThan(0);
    expect(Array.isArray(selector.discoverySources)).toBe(true);
    expect(selector.discoverySources.length).toBeGreaterThan(0);
    for (const source of selector.discoverySources) {
      expect(["report-observed", "operator", "catalogue-probe"]).toContain(source);
    }
    expect([
      "present",
      "ambiguous",
      "invalid",
      "revoked",
      "weak",
      "pass",
      "critical",
      "testing",
      "missing",
      "error",
      "absent",
      "unresolved",
      "not-assessed",
    ]).toContain(selector.dnsState);
    expect(
      selector.snapshotEvidence === null || typeof selector.snapshotEvidence === "object",
    ).toBe(true);
    if (selector.snapshotEvidence !== null) {
      expect(selector.snapshotEvidence.selector).toBe(selector.selector);
      expectStoredObservation(selector.snapshotEvidence.firstObservedAt);
    }
  }
  expect(new Set(health.selectors.map((selector) => selector.selector)).size).toBe(
    health.selectors.length,
  );
  const visibleKeys = [];
  const hiddenKeys = [];
  /** @type {{domain: string, selector: string, lookupName: string, state: string, firstObservedAt: string | null}[]} */
  const keys = historyBody.data.keys;
  for (const key of keys) {
    expect(typeof key.selector).toBe("string");
    expect(key.selector.length).toBeGreaterThan(0);
    expect(key.domain).toBe(policyDomain);
    expect(key.lookupName).toBe(`${key.selector}._domainkey.${policyDomain}`);
    expect(["present", "ambiguous", "absent", "unresolved"]).toContain(key.state);
    expectStoredObservation(key.firstObservedAt);
    const selector = health.selectors.find((item) => item.selector === key.selector);
    const hasKeyHistory =
      ["present", "ambiguous"].includes(key.state) || key.firstObservedAt !== null;
    if (!hasKeyHistory) expect(selector, `Missing provenance for ${key.selector}`).toBeDefined();
    const discovered = selector?.discoverySources.some((source) => source !== "catalogue-probe");
    const retainedRecord =
      selector &&
      (!["missing", "error", "absent", "unresolved", "not-assessed"].includes(selector.dnsState) ||
        selector.snapshotEvidence?.firstObservedAt != null);
    if (hasKeyHistory || discovered || retainedRecord) {
      visibleKeys.push(key);
    } else {
      if (!selector) throw new Error(`Missing provenance for ${key.selector}`);
      expect(selector.discoverySources).toEqual(["catalogue-probe"]);
      hiddenKeys.push(key);
    }
  }

  const screen = page.locator('[data-screen="domain-dkim-keys"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `DKIM keys for ${policyDomain}` }),
  ).toBeVisible();
  await expect(
    screen.getByRole("heading", { name: "Rotate without a delivery gap" }),
  ).toBeVisible();

  await expect(screen.getByRole("status", { name: "Loading DKIM key history" })).toHaveCount(0);
  await expect(screen.getByText("DKIM key history is unavailable", { exact: true })).toHaveCount(0);
  const cards = screen.locator('[data-v2-list-items="dkim-keys"] > [data-v2-list-item]');
  await expect.poll(() => cards.count()).toBe(visibleKeys.length);
  if (visibleKeys.length === 0) {
    await expect(
      screen.getByRole("heading", { name: "No DKIM key observations yet", exact: true }),
    ).toBeVisible();
  } else {
    await expect(
      screen.getByRole("heading", { name: "No DKIM key observations yet", exact: true }),
    ).toHaveCount(0);
    for (const key of visibleKeys) {
      await expect(cards.getByRole("heading", { name: key.selector, exact: true })).toBeVisible();
    }
  }
  for (const key of hiddenKeys) {
    await expect(cards.getByRole("heading", { name: key.selector, exact: true })).toHaveCount(0);
  }
  const probeSummary = screen
    .getByRole("status")
    .filter({ hasText: "catalogue-only selector probe" });
  if (hiddenKeys.length > 0) {
    await expect(probeSummary).toHaveText(
      `${hiddenKeys.length} catalogue-only selector probe${hiddenKeys.length === 1 ? "" : "s"} without key evidence. These are not observed signing selectors or DKIM failures.`,
    );
  } else {
    await expect(probeSummary).toHaveCount(0);
  }

  // Two tenant/domain-scoped stored reads: key history and selector provenance.
  await expect
    .poll(() => [...requests].sort())
    .toEqual([
      `GET /api/v1/assessment-surface?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=30`,
      `GET /api/v1/dkim-keys?policyDomain=${encodeURIComponent(policyDomain)}`,
    ]);
});

/** @param {unknown} value */
function expectStoredObservation(value) {
  expect(value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)))).toBe(
    true,
  );
}

/** @param {import("@playwright/test").Page} page */
async function firstMonitoredDomain(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domain = body?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("The live tenant has no monitored domain for DKIM key history proof.");
  }
  return domain;
}
