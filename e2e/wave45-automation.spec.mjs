import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectV2 = readV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @typedef {{ route: string; screen: string; endpoint: string; marker: string; tableName: string | null; emptyHeading: string }} Surface */

/** @type {readonly Surface[]} */
const surfaces = [
  {
    route: "/alerts",
    screen: "alerts",
    endpoint: "/api/v1/alerts/rules",
    marker: '[data-v2-list="alerts"]',
    tableName: null,
    emptyHeading: "No alert rules are available",
  },
  {
    route: "/scheduled-exports",
    screen: "scheduled-exports",
    endpoint: "/api/v1/scheduled-exports",
    marker: '[data-v2-list="scheduled-exports"]',
    tableName: "Scheduled exports",
    emptyHeading: "No scheduled exports",
  },
  {
    route: "/rollout",
    screen: "rollout",
    endpoint: "/api/v1/rollout",
    marker: '[data-v2-findings="rollout"]',
    tableName: null,
    emptyHeading: "No monitored domains are ready for rollout analysis",
  },
];

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const surface of surfaces) {
  for (const [theme, viewportName, viewport] of appearances) {
    test(`${surface.screen} retains live automation data in ${theme} at ${viewportName} width`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript((preference) => {
        localStorage.setItem("trustheader-theme", preference);
      }, theme);

      const live = await liveSnapshot(page, surface.endpoint);
      const response = await page.goto(surface.route, { waitUntil: "domcontentloaded" });
      expect(response?.ok()).toBe(true);

      const screen = page.locator(`[data-screen="${surface.screen}"]`);
      await expect(screen).toBeVisible({ timeout: 30_000 });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

      const marker = page.locator(surface.marker);
      if (expectV2) await expect(marker).toHaveCount(1);
      else await expect(marker).toHaveCount(0);

      await assertRenderedData({ surface, live, screen });

      const focusTarget = focusTargetFor(screen);
      expect(
        await focusTarget.count(),
        surface.screen + " must expose a focusable control or table region",
      ).toBeGreaterThan(0);
      await focusTarget.focus();
      await expect(focusTarget).toBeFocused();

      const visual = await screen.evaluate((element) => {
        /** @param {Element} node */
        const effectiveBackground = (node) => {
          const canvas = globalThis.document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext("2d", { colorSpace: "srgb" });
          if (context === null) throw new Error("Canvas color measurement is unavailable.");
          /** @type {string[]} */
          const colors = [];
          /** @type {Element | null} */
          let current = node;
          while (current !== null) {
            colors.push(globalThis.getComputedStyle(current).backgroundColor);
            current = current.parentElement;
          }
          context.fillStyle = "white";
          context.fillRect(0, 0, 1, 1);
          for (const color of colors.reverse()) {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
          }
          const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
          return `rgb(${red}, ${green}, ${blue})`;
        };
        /** @param {string} value */
        const relativeLuminance = (value) => {
          const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
          if (value.startsWith("oklch(") || value.startsWith("oklab(")) {
            const [lightness = 0, chroma = 0, hue = 0] = numbers;
            const radians = (hue * Math.PI) / 180;
            const a = value.startsWith("oklab(") ? chroma : chroma * Math.cos(radians);
            const b = value.startsWith("oklab(") ? hue : chroma * Math.sin(radians);
            const l0 = lightness + 0.3963377774 * a + 0.2158037573 * b;
            const m0 = lightness - 0.1055613458 * a - 0.0638541728 * b;
            const s0 = lightness - 0.0894841775 * a - 1.291485548 * b;
            const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
            const [red = 0, green = 0, blue = 0] = [
              4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
              -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
              -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
            ].map((channel) => Math.max(0, Math.min(1, channel)));
            return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
          }
          const rgb = value.startsWith("color(srgb")
            ? numbers.slice(0, 3)
            : numbers.slice(0, 3).map((channel) => channel / 255);
          const weights = [0.2126, 0.7152, 0.0722];
          return rgb
            .map((channel) =>
              channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
            )
            .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
        };
        /** @param {string} foreground @param {string} background */
        const contrastRatio = (foreground, background) => {
          const first = relativeLuminance(foreground);
          const second = relativeLuminance(background);
          return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
        };
        const samples = [...element.querySelectorAll("h1, h2, h3, p, label, th, td, code, span")]
          .filter((node) => {
            const bounds = node.getBoundingClientRect();
            const style = globalThis.getComputedStyle(node);
            return (
              node.textContent?.trim() &&
              bounds.width > 0 &&
              bounds.height > 0 &&
              style.visibility !== "hidden" &&
              style.opacity !== "0"
            );
          })
          .map((node) => {
            const style = globalThis.getComputedStyle(node);
            return contrastRatio(style.color, effectiveBackground(node));
          });
        const active = globalThis.document.activeElement;
        const focusTarget = active instanceof Element ? active : element;
        const focusStyle = globalThis.getComputedStyle(focusTarget);
        return {
          focusContrast: contrastRatio(
            focusStyle.outlineColor,
            effectiveBackground(
              Number.parseFloat(focusStyle.outlineOffset) > 0
                ? (focusTarget.parentElement ?? focusTarget)
                : focusTarget,
            ),
          ),
          focusVisible:
            focusStyle.outlineStyle !== "none" && Number.parseFloat(focusStyle.outlineWidth) > 0,
          pageOverflow: globalThis.document.documentElement.scrollWidth > globalThis.innerWidth,
          samples,
        };
      });
      expect
        .soft(visual.focusVisible, `${surface.screen} focus target must expose visible focus`)
        .toBe(true);
      expect
        .soft(visual.focusContrast, `${surface.screen} focus contrast must meet WCAG`)
        .toBeGreaterThanOrEqual(3);
      expect(
        visual.samples.length,
        `${surface.screen} must expose readable loaded text`,
      ).toBeGreaterThan(0);
      for (const contrast of visual.samples) {
        expect
          .soft(contrast, `${surface.screen} text contrast must meet WCAG AA`)
          .toBeGreaterThanOrEqual(4.5);
      }
      expect(visual.pageOverflow, `${surface.screen} must not overflow the document`).toBe(false);
    });
  }
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} endpoint
 * @returns {Promise<Record<string, unknown>>}
 */
async function liveSnapshot(page, endpoint) {
  const response = await page.request.get(endpoint, { headers: { accept: "application/json" } });
  expect(response.status(), `${endpoint} must remain readable to the configured admin`).toBe(200);
  /** @type {unknown} */
  const body = await response.json();
  if (!isRecord(body) || body.status !== "ok" || !isRecord(body.data)) {
    throw new Error(`${endpoint} did not return a valid live API envelope.`);
  }
  return body.data;
}

/**
 * @param {{ surface: Surface; live: Record<string, unknown>; screen: import("@playwright/test").Locator }} input
 */
async function assertRenderedData({ surface, live, screen }) {
  const rows = collectionFor(surface, live);
  if (rows.length === 0) {
    await expect(
      screen.getByRole("heading", { name: surface.emptyHeading, exact: true }),
    ).toBeVisible();
    return;
  }

  if (surface.screen === "alerts" && expectV2) {
    const groups = screen.getByRole("region", { name: "Rules grouped by type" });
    await expect(groups).toBeVisible();
    await expect(groups.locator("summary")).toHaveCount(
      new Set(rows.map((row) => (isRecord(row) ? row.ruleType : null))).size,
    );
    await expect(groups.locator("li[data-rule-type]")).toHaveCount(rows.length);
    return;
  }

  if (surface.tableName !== null && expectV2) {
    const table = screen.getByRole("table", { name: surface.tableName, exact: true });
    await expect(table).toBeVisible();
    await expect(table.locator("caption")).toHaveCount(1);
    expect(await table.locator("thead th").count()).toBeGreaterThan(0);
    await expect(table.locator("tbody tr")).toHaveCount(rows.length);
    return;
  }

  const firstLabel = renderedLabelFor(surface, rows[0]);
  if (firstLabel === null)
    throw new Error(`${surface.endpoint} returned a row without a usable label.`);
  await expect(screen.getByText(firstLabel, { exact: false }).first()).toBeVisible();
}

/** @param {Surface} surface @param {Record<string, unknown>} live */
function collectionFor(surface, live) {
  const key =
    surface.screen === "alerts"
      ? "rules"
      : surface.screen === "rollout"
        ? "assessments"
        : "schedules";
  const rows = live[key];
  if (!Array.isArray(rows)) throw new Error(`${surface.endpoint} response has no ${key} array.`);
  return rows;
}

/** @param {import("@playwright/test").Locator} screen */
function focusTargetFor(screen) {
  return screen
    .locator(
      '[role="region"][tabindex="0"], .table-scroll[tabindex="0"], [data-v2-list="alerts"] summary, button, a, input, select, textarea',
    )
    .first();
}

/** @param {Surface} surface @param {unknown} row */
function renderedLabelFor(surface, row) {
  if (!isRecord(row)) return null;
  if (surface.screen === "alerts") {
    return typeof row.ruleType === "string" ? alertRuleTitle(row.ruleType) : null;
  }
  if (surface.screen === "scheduled-exports") {
    if (!isRecord(row.scope)) return null;
    return row.scope.kind === "all-domains"
      ? "All monitored domains"
      : typeof row.scope.policyDomain === "string"
        ? row.scope.policyDomain
        : null;
  }
  return typeof row.policyDomain === "string" ? row.policyDomain : null;
}

/** @param {string} ruleType */
function alertRuleTitle(ruleType) {
  /** @type {Record<string, string>} */
  const titles = {
    "new-sender": "New sender detected",
    "compliance-posture-regression": "Compliance regression",
    "assessment-regression": "Assessment score dropped",
    "dns-drift-policy-downgrade": "DNS records changed or policy weakened",
    "failure-spike-delivery-health": "Authentication failures or TLS delivery problems",
    "ingest-pipeline-health": "Unexpected report formats or errors",
    "ingest-pipeline-quiet": "Incoming reports stopped",
    "no-report": "No DMARC aggregate report",
    "registration-change": "Registration change",
    "dependency-failure": "Dependency failure",
    "lockdown-drift": "Non-sending DNS protection changed",
    "inbound-spoof-observed": "Possible impersonation of your domain",
    "correspondent-posture-regression": "Sender’s email security weakened",
    "lookalike-correspondent-observed": "Lookalike sender domain detected",
    "first-contact-surge": "Spike in mail from new senders",
  };
  return titles[ruleType] ?? "Unrecognised alert rule";
}

function readV2Expectation() {
  const value = process.env.WAVE45_EXPECT_AUTOMATION_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_AUTOMATION_V2 must be 0 or 1 when supplied.");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
