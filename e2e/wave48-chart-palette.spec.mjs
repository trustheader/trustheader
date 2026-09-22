import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`Rendered compliance series uses the semantic accent and area treatment in ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    const domain = await firstMonitoredDomain(page);
    const trendResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/assessment-surface",
    );
    await page.goto(`/assessments?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    const trend = await responseTrend(await trendResponse);
    expect(
      trend.points.some(
        /** @param {{ gap: boolean; alignedPassRate: unknown }} point */
        (point) => point.gap === false && typeof point.alignedPassRate === "number",
      ),
      "A rendered-series proof requires at least one observed daily rate.",
    ).toBe(true);

    const panel = page.locator('[aria-labelledby="compliance-trend-heading"]');
    const chart = panel.locator('.compliance-trend-chart[role="img"]');
    await expect(chart).toBeVisible();
    await expect(chart).not.toHaveAttribute("aria-busy", "true");
    await expect(chart.locator("svg").first()).toBeVisible();

    const paint = await chart.locator("svg").evaluate((svg) => {
      const owner = svg.closest("[role=img]");
      if (owner === null) throw new Error("Chart SVG has no labelled owner.");
      const probe = document.createElement("span");
      probe.style.position = "absolute";
      probe.style.visibility = "hidden";
      document.body.append(probe);
      /** @param {string} value */
      const normalizedColor = (value) => {
        probe.style.removeProperty("color");
        probe.style.color = value;
        if (probe.style.color === "") throw new Error("Unsupported rendered chart colour.");
        return getComputedStyle(probe).color;
      };
      const accent = normalizedColor(getComputedStyle(owner).getPropertyValue("--color-bg-accent"));
      const painted = [...svg.querySelectorAll("path, polyline, polygon, circle, rect")].flatMap(
        (node) => {
          const stroke = node.getAttribute("stroke");
          const fill = node.getAttribute("fill");
          const opacity = Number(
            node.getAttribute("fill-opacity") ?? node.getAttribute("opacity") ?? 1,
          );
          return [
            ...(stroke === null || stroke === "none"
              ? []
              : [{ kind: "stroke", color: normalizedColor(stroke), opacity }]),
            ...(fill === null || fill === "none"
              ? []
              : [{ kind: "fill", color: normalizedColor(fill), opacity }]),
          ];
        },
      );
      probe.remove();
      return { accent, painted };
    });

    expect(
      paint.painted.some(
        (candidate) => candidate.kind === "stroke" && candidate.color === paint.accent,
      ),
      `The rendered single series must use --color-bg-accent, not the categorical ladder: ${JSON.stringify(paint)}`,
    ).toBe(true);
    expect(
      paint.painted.some(
        (candidate) =>
          candidate.kind === "fill" &&
          candidate.color === paint.accent &&
          candidate.opacity > 0 &&
          candidate.opacity <= 0.08,
      ),
      `The rendered single series must include the specified 8 percent accent area fill: ${JSON.stringify(paint)}`,
    ).toBe(true);

    const contrasts = await textContrast(panel);
    expect(contrasts.length).toBeGreaterThan(0);
    for (const contrast of contrasts)
      expect(contrast.ratio, JSON.stringify(contrast)).toBeGreaterThanOrEqual(4.5);
  });
}

/** @param {import("@playwright/test").Page} page */
async function firstMonitoredDomain(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domains = body?.data?.domains;
  if (!Array.isArray(domains)) throw new Error("Monitored domain inventory required.");
  for (const { domain } of domains) {
    if (typeof domain !== "string" || domain === "") continue;
    const candidate = await page.request.get(
      `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(domain)}`,
    );
    expect(candidate.ok()).toBe(true);
    const candidateBody = await candidate.json();
    if (
      candidateBody?.data?.complianceTrend?.points?.some(
        /** @param {{ gap: boolean; alignedPassRate: unknown }} point */
        (point) => point.gap === false && typeof point.alignedPassRate === "number",
      )
    )
      return domain;
  }
  throw new Error("No monitored domain has observed daily rates for rendered chart proof.");
}

/** @param {import("@playwright/test").Response} response */
async function responseTrend(response) {
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const trend = body?.data?.complianceTrend;
  if (!Array.isArray(trend?.points)) throw new Error("Compliance trend response was invalid.");
  return trend;
}
