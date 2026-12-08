import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Inbound mapped archetypes retain readable, bounded presentation in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await configureAppearance(page, theme, viewport);
    await installInboundReadRoutes(page);

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await clickInboundNavigation(page);
    const dashboard = page.locator('[data-screen="inbound-correspondents"]');
    await expect(dashboard).toHaveAttribute("data-v2-dashboard", "inbound");
    await expect(dashboard.locator("[data-inbound-summary]")).toHaveCount(1);
    await expect(dashboard.locator("[data-inbound-summary] dt")).toHaveCount(4);
    await expectCoverageDisclosure(dashboard);
    await expectReadableAndBounded(page, dashboard, "Inbound dashboard");
    await expectScrollRegionFocus(
      dashboard.getByRole("region", { name: "Inbound correspondent inventory", exact: true }),
      "Inbound dashboard",
    );

    await page.goto("/inbound/setup", { waitUntil: "domcontentloaded" });
    const editor = page.locator('[data-screen="inbound-setup"]');
    await expect(editor).toHaveAttribute("data-v2-editor", "inbound-setup");
    await expect(
      editor.getByRole("region", { name: "Enable inbound analysis", exact: true }),
    ).toBeVisible();
    await expect(editor.getByRole("region", { name: "Inbound evidence coverage" })).toBeVisible();
    await expectReadableAndBounded(page, editor, "Inbound setup editor");

    await page.goto("/inbound/correspondents/synthetic.invalid", { waitUntil: "domcontentloaded" });
    const detail = page.locator('[data-screen="inbound-correspondent"]');
    await expect(detail).toHaveAttribute("data-v2-detail", "inbound-correspondent");
    await expect(detail.locator("[data-inbound-facts]")).toHaveCount(1);
    await expect(detail.locator("[data-inbound-facts] dt")).toHaveCount(4);
    await expectCoverageDisclosure(detail);
    await expectReadableAndBounded(page, detail, "Inbound correspondent detail");
    await expectScrollRegionFocus(
      detail.getByRole("region", { name: "Scrollable header-derived evidence", exact: true }),
      "Inbound correspondent detail",
    );

    await page.goto("/inbound/signals", { waitUntil: "domcontentloaded" });
    const list = page.locator('[data-screen="inbound-signals"]');
    await expect(list).toHaveAttribute("data-v2-list", "inbound-signals");
    await expect(list.getByRole("region", { name: "Inbound signals", exact: true })).toBeVisible();
    await expectCoverageDisclosure(list);
    await expectReadableAndBounded(page, list, "Inbound signals list");
    await expectScrollRegionFocus(
      list.getByRole("region", { name: "Inbound signals", exact: true }),
      "Inbound signals list",
    );
  });
}

/** @param {import("@playwright/test").Page} page */
async function clickInboundNavigation(page) {
  const navigationTrigger = page.getByRole("button", { name: "Open navigation" });
  if (await navigationTrigger.isVisible()) await navigationTrigger.click();

  const sidebar = page.getByRole("complementary", { name: "Application navigation" });
  await expect(sidebar).toBeVisible();
  const primaryNavigation = sidebar.getByRole("navigation", { name: "Primary navigation" });
  const inboundLink = primaryNavigation.getByRole("link", {
    name: "Inbound analysis",
    exact: true,
  });
  await expect(inboundLink).toBeVisible();
  await expect(inboundLink).toHaveAttribute("href", "/inbound");
  await inboundLink.click();
  await expect(page).toHaveURL((url) => url.pathname === "/inbound");
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {"light" | "dark"} theme
 * @param {{ width: number; height: number }} viewport
 */
async function configureAppearance(page, theme, viewport) {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((preference) => {
    localStorage.setItem("trustheader-theme", preference);
  }, theme);
}

/** @param {import("@playwright/test").Page} page */
async function installInboundReadRoutes(page) {
  await page.route("**/api/v1/inbound/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const data =
      pathname === "/api/v1/inbound/correspondents"
        ? {
            correspondents: [correspondent()],
            quality: quality(),
            extractionLoss: extractionLoss(),
          }
        : pathname === "/api/v1/inbound/setup"
          ? {
              enabled: false,
              privacy: "metadata-only-bodies-discarded-before-any-write",
              channels: [],
              receivingRoutes: [],
              extractionLoss: extractionLoss("unavailable"),
            }
          : pathname === "/api/v1/inbound/signals"
            ? { signals: [signal()], quality: quality(), extractionLoss: extractionLoss() }
            : pathname === "/api/v1/inbound/correspondents/synthetic.invalid"
              ? {
                  correspondent: correspondent(),
                  quality: quality(),
                  extractionLoss: extractionLoss(),
                }
              : null;
    if (data === null) return route.fallback();
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "ok",
        data: {
          ...data,
          coverage: {
            scope: "observed-copies-only",
            completeness: "incomplete",
            bias: "carried-sealed-chain-survival",
            rejectionBoundary: "before-worker",
            fullFlowDenominator: "unavailable",
            lossRate: "unavailable",
          },
        },
      }),
    });
  });
}

/** @param {import("@playwright/test").Locator} screen */
async function expectCoverageDisclosure(screen) {
  const note = screen.locator("details").filter({ hasText: "Coverage and evidence limits" });
  const coverage = screen.getByRole("region", { name: "Inbound evidence coverage" });
  await expect(note).not.toHaveAttribute("open", "");
  await expect(coverage).toBeHidden();
  await note.locator("summary").click();
  await expect(coverage).toBeVisible();
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} screen
 * @param {string} name
 */
async function expectReadableAndBounded(page, screen, name) {
  const contrasts = await textContrast(screen);
  expect(contrasts.length, `${name} must expose readable text.`).toBeGreaterThan(0);
  for (const contrast of contrasts) {
    expect(contrast.ratio, `${name} AA: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
  }
  const geometry = await page.evaluate(() => ({
    innerWidth: globalThis.innerWidth,
    scrollWidth: globalThis.document.documentElement.scrollWidth,
  }));
  expect(
    geometry.scrollWidth,
    `${name} must not overflow the document horizontally.`,
  ).toBeLessThanOrEqual(geometry.innerWidth);
}

/**
 * @param {import("@playwright/test").Locator} region
 * @param {string} name
 */
async function expectScrollRegionFocus(region, name) {
  await expect(region).toBeVisible();
  await region.focus();
  await expect(region).toBeFocused();
  const focus = await focusAppearance(region);
  expect(focus.visible, `${name} scroll region needs a visible focus indicator.`).toBe(true);
  expect(
    focus.contrast,
    `${name} focus indicator must meet non-text contrast.`,
  ).toBeGreaterThanOrEqual(3);
}

function correspondent() {
  return {
    domain: "synthetic.invalid",
    firstSeenAt: "2026-09-01T10:00:00.000Z",
    lastSeenAt: "2026-09-01T10:03:00.000Z",
    volume: 4,
    forwardedVolume: 1,
    listVolume: 1,
    firstContact: true,
    verdictMix: { pass: 1, fail: 0, none: 0, notAssessable: 1 },
    arcEvidence: [
      {
        receivedAt: "2026-09-01T10:02:00.000Z",
        authenticationResults: ["synthetic-arc-authentication-results"],
        seals: ["synthetic-arc-seal"],
      },
    ],
  };
}

function quality() {
  return {
    status: "not-assessable",
    qualityState: "not-assessable",
    exclusion: { fromScores: true, fromRates: true, visible: true },
  };
}

function extractionLoss(state = "partial") {
  return state === "partial"
    ? {
        window: { start: "2026-09-01T00:00:00.000Z", end: "2026-10-01T00:00:00.000Z" },
        observationState: "partial",
        recordedRejections: 3,
        byReason: [{ reason: "inbound-non-message-part-too-large", count: 3 }],
        rejectionShare: null,
      }
    : {
        window: { start: "2026-09-01T00:00:00.000Z", end: "2026-10-01T00:00:00.000Z" },
        observationState: "unavailable",
        recordedRejections: null,
        byReason: [],
        rejectionShare: null,
      };
}

function signal() {
  return {
    id: "synthetic:not-assessable",
    kind: "not-assessable",
    subjectCorrespondentDomain: "synthetic.invalid",
    observedAt: "2026-09-01T10:03:00.000Z",
  };
}
