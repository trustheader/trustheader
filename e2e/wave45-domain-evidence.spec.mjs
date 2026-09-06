import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectsV2 = readExpectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number, height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Domain TLS, reporter, subdomain, and DKIM evidence in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);

    const domain = await firstDomain(page);
    await verifyTls(page, domain);
    await verifyReporters(page, domain);
    await verifySubdomains(page, domain);
    await verifyDkim(page, domain);

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  });
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifyTls(page, domain) {
  const api = "/api/v1/tls-policy-effectiveness?policyDomain=" + encodeURIComponent(domain);
  const body = await get200(page, api);
  const data = requireDataForDomain(body, domain, "TLS policy effectiveness");
  const noReports = data.evidenceAvailability === "no-reports";
  expect(typeof data.evidenceAvailability).toBe("string");
  expect(Array.isArray(data.servedPolicies)).toBe(true);
  expect(Array.isArray(data.periods)).toBe(true);
  expect(Array.isArray(data.failures)).toBe(true);
  const surface = await visit(page, "/domains/" + encodeURIComponent(domain) + "/tls-policy", api, {
    screen: "domain-tls-policy",
    v2: "[data-v2-explorer='domain-tls-policy']",
  });
  await expect(
    surface.getByRole("heading", { name: "MTA-STS effectiveness for " + domain }),
  ).toBeVisible();
  if (noReports) {
    await expect(
      surface.getByRole("heading", { name: "No TLS reports to correlate" }),
    ).toBeVisible();
  } else {
    const servedPolicies = surface.getByRole("table", {
      name: "Served MTA-STS policy versions",
      exact: true,
    });
    await expect(servedPolicies).toBeVisible();
    await expect(servedPolicies.locator("tbody tr").first()).toBeVisible();
  }
  await present(surface, "TLS policy effectiveness");
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifyReporters(page, domain) {
  const api = "/api/v1/reporter-coverage?policyDomain=" + encodeURIComponent(domain);
  const body = await get200(page, api);
  const data = requireDataForDomain(body, domain, "Reporter coverage");
  expect(Array.isArray(data.reporters)).toBe(true);
  const empty = data.receiptEvidence === "no-receipts";
  expect(["available", "no-receipts"]).toContain(data.receiptEvidence);
  if (empty) expect(data.reporters, "No-receipts must be a true empty state.").toEqual([]);

  const surface = await visit(page, "/domains/" + encodeURIComponent(domain) + "/reporters", api, {
    screen: "Reporter coverage",
    v2: "[data-v2-list='reporters']",
  });
  await expect(surface.getByRole("heading", { name: "Reporter coverage" })).toBeVisible();
  if (empty) {
    await expect(
      surface.getByRole("heading", { name: "No aggregate or TLS report receipts observed" }),
    ).toBeVisible();
  } else {
    await expect(surface.locator("tbody tr").first()).toBeVisible();
  }
  await present(surface, "Reporter coverage");
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifySubdomains(page, domain) {
  const api = "/api/v1/subdomains?policyDomain=" + encodeURIComponent(domain);
  const body = await get200(page, api);
  const data = requireDataForDomain(body, domain, "Subdomain inventory");
  const inventory = data.inventory;
  if (!Array.isArray(inventory)) throw new Error("Subdomain inventory must be an array.");
  expect(data.certificateTransparencyCoverage).toBe("persisted-observations-only");
  const empty = inventory.length === 0;

  const surface = await visit(page, "/domains/" + encodeURIComponent(domain) + "/subdomains", api, {
    screen: "domain-subdomains",
    v2: "[data-v2-list='subdomains']",
  });
  await expect(surface.getByRole("heading", { name: "Subdomains for " + domain })).toBeVisible();
  if (empty) {
    await expect(surface.getByRole("heading", { name: "No subdomains observed" })).toBeVisible();
  } else {
    await expect(surface.locator("tbody tr").first()).toBeVisible();
  }
  await present(surface, "Subdomain inventory");
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifyDkim(page, domain) {
  const api = "/api/v1/dkim-keys?policyDomain=" + encodeURIComponent(domain);
  const body = await get200(page, api);
  const data = requireDkimData(body);
  const keys = data.keys;
  if (!Array.isArray(keys)) throw new Error("DKIM key history must be an array.");
  const empty = keys.length === 0;

  const surface = await visit(page, "/domains/" + encodeURIComponent(domain) + "/dkim-keys", api, {
    screen: "domain-dkim-keys",
    v2: "[data-v2-list='dkim-keys']",
  });
  await expect(surface.getByRole("heading", { name: "DKIM keys for " + domain })).toBeVisible();
  await expect(
    surface.getByRole("heading", { name: "Rotate without a delivery gap" }),
  ).toBeVisible();
  if (empty) {
    await expect(
      surface.getByRole("heading", { name: "No DKIM key observations yet" }),
    ).toBeVisible();
  } else {
    const cards = expectsV2
      ? surface.locator("[data-v2-list-item]")
      : surface.locator(".domain-dkim-key-card");
    await expect(cards.first()).toBeVisible();
  }
  await present(surface, "DKIM key history");
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} route
 * @param {string} expectedApi
 * @param {{ screen: string, v2: string }} expected
 */
async function visit(page, route, expectedApi, expected) {
  /** @type {{ path: string, status: number }[]} */
  const responses = [];
  /** @param {import("@playwright/test").Response} response */
  const onResponse = (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname.startsWith("/api/v1/")) {
      responses.push({ path: url.pathname + url.search, status: response.status() });
    }
  };
  page.on("response", onResponse);
  try {
    const navigation = await page.goto(route, { waitUntil: "domcontentloaded" });
    expect(navigation?.status(), "Page route must return 200.").toBe(200);
    await expect.poll(() => responses).toEqual([{ path: expectedApi, status: 200 }]);
  } finally {
    page.off("response", onResponse);
  }

  const screen = expected.screen.startsWith("domain-")
    ? page.locator("[data-screen='" + expected.screen + "']")
    : page.getByRole("region", { name: expected.screen, exact: true });
  await expect(screen).toBeVisible({ timeout: 30_000 });
  // The planned marker may sit on the existing screen root or on a contained V2 region.
  const candidate = page.locator(expected.v2);
  if (expectsV2) {
    await expect(candidate).toHaveCount(1);
    await expect(
      screen.locator(
        ".muted, .state-grid, .domain-dkim-key-list, .domain-dkim-key-card, .domain-dkim-rotation-guidance",
      ),
    ).toHaveCount(0);
    return candidate;
  }
  await expect(candidate).toHaveCount(0);
  return screen;
}

/** @param {import("@playwright/test").Page} page @param {string} path */
async function get200(page, path) {
  const response = await page.request.get(path, {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.status(), "GET " + path + " must return 200.").toBe(200);
  return response.json();
}

/** @param {unknown} body */
function requireDkimData(body) {
  if (!isRecord(body) || body.status !== "ok" || !isRecord(body.data)) {
    throw new Error("DKIM key history must return a JSON success response.");
  }
  return body.data;
}

/** @param {unknown} body @param {string} domain @param {string} name */
function requireDataForDomain(body, domain, name) {
  if (
    !isRecord(body) ||
    body.status !== "ok" ||
    !isRecord(body.data) ||
    body.data.policyDomain !== domain
  ) {
    throw new Error(name + " must return a tenant-scoped JSON success response.");
  }
  return body.data;
}

/** @param {import("@playwright/test").Locator} surface @param {string} name */
async function present(surface, name) {
  const text = await textContrast(surface);
  expect(text, name + " must contain readable visible text.").not.toEqual([]);
  for (const sample of text) {
    expect
      .soft(sample.ratio, name + " AA contrast: " + JSON.stringify(sample))
      .toBeGreaterThanOrEqual(4.5);
  }

  const geometry = await surface.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    parentWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
    scrollWidth: globalThis.document.documentElement.scrollWidth,
    viewportWidth: globalThis.innerWidth,
  }));
  expect(geometry.width, name + " must fit its parent.").toBeLessThanOrEqual(
    geometry.parentWidth + 1,
  );
  expect(geometry.scrollWidth, name + " must not overflow horizontally.").toBeLessThanOrEqual(
    geometry.viewportWidth,
  );

  const focusTargets = surface.locator(
    "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [role='region'][tabindex='0']",
  );
  const count = Math.min(await focusTargets.count(), 3);
  for (let index = 0; index < count; index += 1) {
    const control = focusTargets.nth(index);
    await control.focus();
    await expect(control).toBeFocused();
    const focus = await focusAppearance(control);
    expect.soft(focus.visible, name + " focus must be visible.").toBe(true);
    expect.soft(focus.contrast, name + " focus contrast.").toBeGreaterThanOrEqual(3);
  }
}

/** @param {import("@playwright/test").Page} page */
async function firstDomain(page) {
  const body = await get200(page, "/api/v1/domains");
  const domains =
    isRecord(body) && isRecord(body.data) && Array.isArray(body.data.domains)
      ? body.data.domains
      : [];
  const first = domains.find(
    (item) => isRecord(item) && typeof item.domain === "string" && item.domain !== "",
  );
  if (!isRecord(first) || typeof first.domain !== "string") {
    throw new Error("A monitored domain is required for domain evidence proof.");
  }
  return first.domain;
}

function readExpectation() {
  const value = process.env.WAVE45_EXPECT_DOMAIN_EVIDENCE_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_DOMAIN_EVIDENCE_V2 must be 0 or 1 when supplied.");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
