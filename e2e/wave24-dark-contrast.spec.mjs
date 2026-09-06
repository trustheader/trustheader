import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("dark theme button and status text meets WCAG AA contrast", async ({ page }) => {
  // Five API GETs: one direct domain selection; then the mounted domains and reports surfaces read
  // domain scope, report data, report-index data, and named source entities.
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for dark-theme contrast proof.");
  }

  /** @type {string[]} */
  const apiGets = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname.startsWith("/api/v1/")) {
      apiGets.push(`${url.pathname}:${String(response.status())}`);
    }
  });
  await page.addInitScript(() => localStorage.setItem("trustheader-theme", "dark"));
  await page.goto("/domains");
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("link", { name: "Add domain", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  const domainRatios = await measureContrast(
    page,
    "button, a[data-slot=button], [data-slot=status-word], [data-v2-status-word]",
  );
  expect(
    domainRatios.length,
    "the domains surface must populate controls or badges",
  ).toBeGreaterThan(0);

  await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`);
  await expect(page.getByRole("region", { name: "Report browser", exact: true })).toBeVisible({
    timeout: 30_000,
  });

  const reportRatios = await measureContrast(
    page,
    "button, a[data-slot=button], [data-slot=status-word], [data-v2-status-word]",
  );
  expect(
    reportRatios.length,
    "the reports surface must populate controls and badges",
  ).toBeGreaterThan(0);
  for (const result of [...domainRatios, ...reportRatios]) {
    expect(result.ratio, `${result.label} dark-theme contrast`).toBeGreaterThanOrEqual(4.5);
  }
  expect(apiGets.sort()).toEqual(
    [
      "/api/v1/domains:200",
      "/api/v1/report-surface:200",
      "/api/v1/reports:200",
      "/api/v1/source-entities:200",
    ].sort(),
  );
});

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} selector
 */
async function measureContrast(page, selector) {
  return page.locator(selector).evaluateAll((nodes) => {
    /** @param {string} value */
    const luminance = (value) => {
      const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
      if (value.startsWith("oklch(")) {
        const [L = 0, C = 0, hue = 0] = numbers;
        const radians = (hue * Math.PI) / 180;
        const a = C * Math.cos(radians);
        const b = C * Math.sin(radians);
        const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
        const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
        const s0 = L - 0.0894841775 * a - 1.291485548 * b;
        const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
        const rgb = [
          4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
          -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
          -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ].map((channel) => Math.max(0, Math.min(1, channel)));
        const [red = 0, green = 0, blue = 0] = rgb;
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      }
      const rgb = value.startsWith("color(srgb")
        ? numbers.slice(0, 3)
        : numbers.slice(0, 3).map((channel) => channel / 255);
      const linear = rgb.map((channel) =>
        channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
      );
      const [red = 0, green = 0, blue = 0] = linear;
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      /** @type {Element | null} */
      let current = node;
      while (current instanceof Element) {
        const color = getComputedStyle(current).backgroundColor;
        if (color !== "transparent" && !color.endsWith(", 0)")) return color;
        current = current.parentElement;
      }
      return "rgb(255, 255, 255)";
    };
    return nodes
      .filter(
        (node) =>
          node.textContent?.trim() &&
          node.getBoundingClientRect().width > 0 &&
          node.getBoundingClientRect().height > 0,
      )
      .map((node) => {
        const style = getComputedStyle(node);
        const foreground = luminance(style.color);
        const background = luminance(effectiveBackground(node));
        return {
          label: node.textContent?.trim() ?? node.className,
          ratio:
            (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
        };
      });
  });
}
