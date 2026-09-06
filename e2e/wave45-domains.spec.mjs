import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedDomainsV2 = readDomainsV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Domains List, Detail, and Editor retain readable GET-only presentation in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    /** @type {string[]} */
    const prohibitedRequests = [];
    await page.route("**/api/v1/**", (route) => {
      const method = route.request().method();
      if (["POST", "PATCH", "PUT", "DELETE"].includes(method)) {
        prohibitedRequests.push(`${method} ${new URL(route.request().url()).pathname}`);
        return route.abort();
      }
      return route.continue();
    });
    await page.route("**/api/v1/mta-sts/preview**", (route) => route.abort());

    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    const listResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/domains" &&
        response.request().method() === "GET" &&
        response.status() === 200,
      { timeout: 30_000 },
    );
    const navigation = await page.goto("/domains", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);
    await listResponse;
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const screen = page.locator('[data-screen="domains"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    const list = screen.locator(
      expectedDomainsV2 ? '[data-v2-list="domains"]' : ".domain-list-panel",
    );
    await expect(list).toBeVisible();
    await expectMarkers(screen, "list");

    const rows = expectedDomainsV2 ? list.locator("tbody tr") : list.locator(".domain-list-row");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), "Domains List must retain a populated response").toBeGreaterThan(0);
    await assertSurfacePresentation(list);

    const domain = await firstDomain(page);
    const detailResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/v1/domains/${encodeURIComponent(domain)}` &&
        response.request().method() === "GET" &&
        response.status() === 200,
      { timeout: 30_000 },
    );
    const detailNavigation = await page.goto(`/domains/${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    expect(detailNavigation?.ok()).toBe(true);
    await detailResponse;
    const detail = screen.locator(
      expectedDomainsV2 ? '[data-v2-detail="domains"]' : ".domain-detail-panel",
    );
    await expect(detail).toBeVisible({ timeout: 30_000 });
    await expectMarkers(screen, "detail");
    await assertSurfacePresentation(detail);

    const editorNavigation = await page.goto("/domains/new", { waitUntil: "domcontentloaded" });
    expect(editorNavigation?.ok()).toBe(true);
    const editor = screen.locator(
      expectedDomainsV2 ? '[data-v2-editor="domain-add"]' : ".domain-add-panel",
    );
    await expect(editor).toBeVisible({ timeout: 30_000 });
    await expectMarkers(screen, "editor");
    await expect(editor.getByLabel("Monitored domain", { exact: true })).toBeVisible();
    await expect(editor.getByRole("button", { name: "Add domain", exact: true })).toBeVisible();
    expect(prohibitedRequests, "browser proof must never make a DNS or mutation request").toEqual(
      [],
    );
    await assertSurfacePresentation(editor);
  });
}

/** @param {import("@playwright/test").Locator} surface */
async function assertSurfacePresentation(surface) {
  const measurements = await textContrast(surface);
  expect(measurements, "Domains surface must include readable text").not.toEqual([]);
  for (const measurement of measurements) {
    expect
      .soft(measurement.ratio, "Domains text must meet WCAG AA contrast")
      .toBeGreaterThanOrEqual(4.5);
  }
  await assertNoHorizontalOverflow(surface);
  await assertFocusContrast(surface);
}

/** @param {import("@playwright/test").Page} page */
async function firstDomain(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(response.ok()).toBe(true);
  /** @type {unknown} */
  const body = await response.json();
  const domains =
    isRecord(body) && isRecord(body.data) && Array.isArray(body.data.domains)
      ? body.data.domains
      : [];
  const candidate = domains.find(
    (item) => isRecord(item) && typeof item.domain === "string" && item.domain !== "",
  );
  if (candidate === undefined || !isRecord(candidate) || typeof candidate.domain !== "string") {
    throw new Error("A populated monitored-domain response is required for Domain Detail proof.");
  }
  return candidate.domain;
}

/** @param {import("@playwright/test").Locator} screen @param {"list" | "detail" | "editor"} view */
async function expectMarkers(screen, view) {
  const markers = {
    list: '[data-v2-list="domains"]',
    detail: '[data-v2-detail="domains"]',
    editor: '[data-v2-editor="domain-add"]',
  };
  const marker = screen.page().locator(markers[view]);
  if (expectedDomainsV2) {
    await expect(marker).toHaveCount(1);
  } else {
    await expect(marker).toHaveCount(0);
  }
}

/** @param {import("@playwright/test").Locator} surface */
async function assertFocusContrast(surface) {
  const targets = surface.locator(
    "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), summary",
  );
  const count = Math.min(await targets.count(), 3);
  expect
    .soft(count, "Each Domains surface must expose at least three focusable controls")
    .toBeGreaterThanOrEqual(3);
  for (let index = 0; index < count; index += 1) {
    const target = targets.nth(index);
    await target.focus();
    await expect.soft(target).toBeFocused();
    const focus = await focusAppearance(target);
    expect.soft(focus.visible, "Focused control must expose a visible indicator").toBe(true);
    expect
      .soft(focus.contrast, "Focused control must meet graphical contrast")
      .toBeGreaterThanOrEqual(3);
  }
}

/** @param {import("@playwright/test").Locator} surface */
async function assertNoHorizontalOverflow(surface) {
  const geometry = await surface.evaluate((element) => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: innerWidth,
    surfaceWidth: element.getBoundingClientRect().width,
    parentWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
  }));
  expect(geometry.surfaceWidth).toBeLessThanOrEqual(geometry.parentWidth + 1);
  expect(
    geometry.documentWidth,
    "Domains must not overflow the document horizontally",
  ).toBeLessThanOrEqual(geometry.viewportWidth);
}

function readDomainsV2Expectation() {
  const value = process.env.WAVE45_EXPECT_DOMAINS_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_DOMAINS_V2 must be 0 or 1 when supplied.");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
