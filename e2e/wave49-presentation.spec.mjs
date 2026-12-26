import { expect, test } from "@playwright/test";

import { chartPaletteForTheme } from "../src/client/chart-palette.js";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { graphicalContrast, svgTextContrast, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`Reports renders categorical sources and semantic outcomes in ${theme}`, async ({
    page,
  }) => {
    const mutations = await installReportChartFixture(page, theme);

    await page.goto("/reports?policyDomain=synthetic.invalid", {
      waitUntil: "domcontentloaded",
    });
    const screen = page.locator('[data-screen="reports"]');
    await expect(screen).toHaveAttribute("data-v2-explorer", "reports");
    await screen.getByRole("tab", { name: "Alignment & volume", exact: true }).click();

    const charts = screen.locator('[data-v2-report-charts="alignment-and-source"]');
    await expect(charts).toBeVisible();

    const outcomeChart = charts.getByRole("group", {
      name: "Authentication outcome chart",
      exact: true,
    });
    const sourceChart = charts.getByRole("group", {
      name: "Top sending sources chart",
      exact: true,
    });
    await expect(outcomeChart).toBeVisible();
    await expect(sourceChart).toBeVisible();
    await expect(outcomeChart.locator("svg")).toBeVisible();
    await expect(sourceChart.locator("svg")).toBeVisible();

    const paint = await chartPaints(outcomeChart, sourceChart, theme);
    expect(paint.outcomeFills).toEqual(expect.arrayContaining(paint.outcomePalette));
    expect(paint.sourceFills).toEqual(expect.arrayContaining(paint.sourcePalette.slice(0, 2)));
    const seriesPaint = [...paint.outcomePalette, ...paint.sourcePalette];
    const graphical = (await graphicalContrast(charts)).filter((sample) =>
      seriesPaint.includes(sample.foreground),
    );
    expect(
      graphical,
      "Chart proof must measure graphical paint against its composited surface.",
    ).not.toEqual([]);
    for (const sample of graphical) {
      expect(
        sample.ratio,
        `Chart graphical paint must meet the 3:1 threshold: ${JSON.stringify(sample)}`,
      ).toBeGreaterThanOrEqual(3);
    }

    const svgLabels = await svgTextContrast(charts);
    expect(svgLabels.length, "The rendered chart must have visible SVG labels.").toBeGreaterThan(0);
    const contrast = [...(await textContrast(charts)), ...svgLabels];
    expect(contrast.length, "Chart region must contain readable labels.").toBeGreaterThan(0);
    for (const sample of contrast) {
      expect(sample.ratio, `${sample.tag} text must meet AA.`).toBeGreaterThanOrEqual(4.5);
    }
    expect(mutations, "Controlled presentation proof must not write to the service.").toEqual([]);
  });
}

for (const theme of themes) {
  test(`Reports renders charts from a genuinely populated read-only projection in ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
    const mutations = await blockWrites(page);
    const populated = await populatedReportDomain(page);
    const { domain } = populated;

    await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    const screen = page.locator('[data-screen="reports"]');
    await screen.getByRole("tab", { name: "Alignment & volume", exact: true }).click();
    const charts = screen.locator('[data-v2-report-charts="alignment-and-source"]');
    await expect(charts).toBeVisible();
    await expect(
      charts
        .getByRole("group", { name: "Authentication outcome chart", exact: true })
        .locator("svg"),
    ).toBeVisible();
    if (populated.sourceCount >= 2) {
      await expect(
        charts
          .getByRole("group", { name: "Top sending sources chart", exact: true })
          .locator("svg"),
      ).toBeVisible();
    } else {
      test.info().annotations.push({
        type: "boundary",
        description: "The deployed read-only projection has fewer than two source categories.",
      });
    }
    expect(mutations, "Genuine read-only chart proof must not write to the service.").toEqual([]);
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function installReportChartFixture(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);

  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      mutations.push(request.method());
      await route.abort();
      return;
    }
    const url = new URL(request.url());
    const data =
      url.pathname === "/api/v1/domains"
        ? { domains: [{ domain: "synthetic.invalid" }] }
        : url.pathname === "/api/v1/report-surface"
          ? reportSurfaceFixture()
          : url.pathname === "/api/v1/reports"
            ? { reports: [] }
            : url.pathname === "/api/v1/source-entities"
              ? { entities: [] }
              : null;
    if (data === null) {
      await route.abort();
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ status: "ok", data }),
    });
  });
  return mutations;
}

/** @param {import("@playwright/test").Page} page */
async function blockWrites(page) {
  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    if (route.request().method() === "GET") {
      await route.continue();
      return;
    }
    mutations.push(route.request().method());
    await route.abort();
  });
  return mutations;
}

/** @param {import("@playwright/test").Page} page */
async function populatedReportDomain(page) {
  const inventory = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(inventory.ok(), "A genuine chart proof requires a readable domain inventory.").toBe(true);
  const body = await inventory.json();
  const domains = body?.data?.domains;
  if (!Array.isArray(domains))
    throw new Error("A genuine chart proof requires a domain inventory.");
  for (const item of domains) {
    const { domain: candidateDomain } = item ?? {};
    if (typeof candidateDomain !== "string" || candidateDomain === "") continue;
    const projection = await page.request.get(
      `/api/v1/report-surface?policyDomain=${encodeURIComponent(candidateDomain)}`,
      { headers: { accept: "application/json", ...accessHeaders } },
    );
    if (!projection.ok()) continue;
    const data = (await projection.json())?.data;
    if (Array.isArray(data?.alignment?.buckets)) {
      /** @type {readonly { key?: unknown; messageCount?: unknown }[]} */
      const buckets = data.alignment.buckets;
      const knownMessages = buckets.reduce(
        (total, bucket) =>
          bucket?.key === "unknown" || typeof bucket?.messageCount !== "number"
            ? total
            : total + bucket.messageCount,
        0,
      );
      if (knownMessages > 0) {
        return {
          domain: candidateDomain,
          sourceCount: Array.isArray(data?.sourceVolume?.rows) ? data.sourceVolume.rows.length : 0,
        };
      }
    }
  }
  throw new Error("No genuine projection contains a nonzero known authentication outcome.");
}

function reportSurfaceFixture() {
  return {
    reports: [],
    failureReports: [],
    failureReportPrivacy: {
      retained: "Authentication and domain fields are retained.",
      discarded: "Local-parts and message content are discarded.",
      rawArchive: "Raw failure reports expire with derived data.",
    },
    triageItems: [],
    sourceVolume: {
      rows: [
        {
          sourceIp: "192.0.2.10",
          providerName: null,
          totalMessages: 40,
          passMessages: 17,
          failMessages: 18,
          unknownMessages: 5,
          alignedPassRate: 48.6,
          sourceHref: "/sources/192.0.2.10",
        },
        {
          sourceIp: "192.0.2.11",
          providerName: null,
          totalMessages: 20,
          passMessages: 9,
          failMessages: 8,
          unknownMessages: 3,
          alignedPassRate: 52.9,
          sourceHref: "/sources/192.0.2.11",
        },
      ],
      longTail: null,
    },
    alignment: {
      totalMessages: 60,
      compliantMessages: 26,
      failedMessages: 26,
      unknownMessages: 8,
      alignedPassRate: 50,
      buckets: [
        {
          key: "both",
          label: "Both aligned",
          messageCount: 12,
          percentage: 20,
          compliant: true,
        },
        {
          key: "dkim-only",
          label: "DKIM aligned only",
          messageCount: 8,
          percentage: 13.3,
          compliant: true,
        },
        {
          key: "spf-only",
          label: "SPF aligned only",
          messageCount: 6,
          percentage: 10,
          compliant: true,
        },
        {
          key: "neither",
          label: "Neither aligned",
          messageCount: 26,
          percentage: 43.3,
          compliant: false,
        },
        {
          key: "unknown",
          label: "Unknown outcome",
          messageCount: 8,
          percentage: 13.3,
          compliant: null,
        },
      ],
      details: [],
    },
  };
}

/**
 * @param {import("@playwright/test").Locator} outcomeChart
 * @param {import("@playwright/test").Locator} sourceChart
 * @param {"light" | "dark"} theme
 */
async function chartPaints(outcomeChart, sourceChart, theme) {
  const outcome = await outcomeChart.evaluate((root) => {
    /** @param {string} value */
    const normalize = (value) => {
      if (value.trim() === "") throw new Error("Cannot normalize an empty chart palette token.");
      const probe = document.createElement("span");
      probe.style.color = value;
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    /** @param {Element} chartRoot */
    const fills = (chartRoot) =>
      [...chartRoot.querySelectorAll("svg rect, svg path")]
        .map((node) => node.getAttribute("fill"))
        .filter(
          /** @param {string | null} value @returns {value is string} */
          (value) =>
            value !== null && value.trim() !== "" && value !== "none" && value !== "transparent",
        )
        .map(normalize);
    const styles = getComputedStyle(root);
    /** @param {string} name */
    const paletteToken = (name) => {
      const value = styles.getPropertyValue(name).trim();
      if (value === "") throw new Error(`Chart palette token ${name} is unresolved.`);
      return normalize(value);
    };
    return {
      outcomePalette: [
        "--color-status-ok",
        "--color-status-warn",
        "--color-bg-accent",
        "--color-status-fail",
        "--color-fg-muted",
      ].map(paletteToken),
      outcomeFills: fills(root),
    };
  });
  const source = await sourceChart.evaluate(
    (root, palette) => {
      /** @param {string} value */
      const normalize = (value) => {
        const probe = document.createElement("span");
        probe.style.color = value;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const sourceFills = [...root.querySelectorAll("svg rect, svg path")]
        .map((node) => node.getAttribute("fill"))
        .filter(
          /** @param {string | null} value @returns {value is string} */
          (value) =>
            value !== null && value.trim() !== "" && value !== "none" && value !== "transparent",
        )
        .map(normalize);
      return { sourceFills, sourcePalette: palette.map(normalize) };
    },
    Object.values(chartPaletteForTheme(theme)),
  );
  return { ...outcome, ...source };
}
