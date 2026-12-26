import { readFileSync } from "node:fs";
import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chartPaletteForTheme } from "../../src/client/chart-palette.js";

let browser;
let script;

beforeAll(async () => {
  const result = await build({
    stdin: { contents: fixture, loader: "jsx", resolveDir: process.cwd() },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => browser?.close());

async function withChartPage(path, { theme = "light" } = {}, run) {
  const page = await browser.newPage();
  try {
    await page.emulateMedia({ colorScheme: theme });
    await page.route("**/*", (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/fixture.js") {
        return route.fulfill({ contentType: "text/javascript", body: script });
      }
      if (pathname === "/console.css") {
        return route.fulfill({
          contentType: "text/css",
          body: `${readFileSync("node_modules/@m7kni/ui/dist/tokens.css", "utf8")}\n${readFileSync("src/client/console.css", "utf8")}`,
        });
      }
      if (!route.request().isNavigationRequest()) return route.abort();
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en" data-theme="${theme}"><link rel="stylesheet" href="/console.css"><main class="main-content" id="root"></main><script src="/fixture.js"></script></html>`,
      });
    });
    await page.goto(`https://console.example.invalid${path}`);
    await page.waitForSelector("svg", { timeout: 5000 });
    await run(page);
  } finally {
    await page.close();
  }
}

describe("chart decals, ARIA attributes, and keyboard legends (#37)", () => {
  it.each(["light", "dark"])(
    "renders 2px --color-bg-surface borders and 5 distinct decal patterns on stacked outcome bars in %s mode",
    async (theme) => {
      await withChartPage("/reports", { theme }, async (page) => {
        const result = await page.evaluate(() => {
          const outcomeSection = document.querySelector(
            '[data-v2-report-charts="alignment-and-source"]',
          );
          const svg = outcomeSection?.querySelector("svg");
          const expectedSurface = getComputedStyle(document.documentElement)
            .getPropertyValue("--color-bg-surface")
            .trim();
          const probe = document.createElement("span");
          probe.style.color = expectedSurface;
          document.body.append(probe);
          const normalizedSurface = getComputedStyle(probe).color;
          probe.remove();

          const barPaths = [...(svg?.querySelectorAll('path[stroke-width="2"]') ?? [])];
          const computedStrokes = barPaths.map((p) => getComputedStyle(p).stroke);
          const patternFills = barPaths
            .map((p) => p.getAttribute("fill"))
            .filter((fill) => typeof fill === "string" && fill.startsWith("url("));
          const patterns = [...(svg?.querySelectorAll("defs pattern") ?? [])].map((pattern) =>
            JSON.stringify({
              width: pattern.getAttribute("width"),
              height: pattern.getAttribute("height"),
              transform: pattern.getAttribute("patternTransform"),
              inner: pattern.innerHTML.trim(),
            }),
          );
          return {
            normalizedSurface,
            barCount: barPaths.length,
            computedStrokes,
            patternFills: [...new Set(patternFills)],
            distinctPatternCount: new Set(patterns).size,
          };
        });

        expect(result.barCount).toBeGreaterThanOrEqual(10);
        expect(result.computedStrokes.every((s) => s === result.normalizedSurface)).toBe(true);
        expect(result.patternFills).toHaveLength(5);
        expect(result.distinctPatternCount).toBe(5);
      });
    },
    30_000,
  );

  it("removes role=img from Chart outer wrapper and exposes dynamic ECharts ARIA data description", async () => {
    await withChartPage("/chart-aria", {}, async (page) => {
      const info = await page.evaluate(() => {
        const wrapper = document.querySelector(".chart");
        const imgNode = wrapper?.querySelector('[role="img"]');
        const control = wrapper?.querySelector("button");
        return {
          wrapperRole: wrapper?.getAttribute("role"),
          controlInsideImg: Boolean(imgNode?.contains(control)),
          imgAriaLabel: imgNode?.getAttribute("aria-label") ?? "",
        };
      });

      expect(info.wrapperRole).not.toBe("img");
      expect(info.controlInsideImg).toBe(false);
      expect(info.imgAriaLabel).toContain("This is a chart");
      expect(info.imgAriaLabel).toContain("Both aligned");
      expect(info.imgAriaLabel).not.toBe("Interactive test chart");

      const snapshot = await page.locator(".chart").ariaSnapshot();
      expect(snapshot).toContain('button "Custom toggle"');
      expect(snapshot).toContain("This is a chart");
    });
  }, 30_000);

  it("exposes keyboard-operable legend buttons with focus rings, aria-pressed state, series toggling, and theme persistence", async () => {
    await withChartPage("/reports", { theme: "light" }, async (page) => {
      const outcomeLegend = page.getByRole("group", { name: "Authentication outcome legend" });
      const sourceLegend = page.getByRole("group", { name: "Top sending sources legend" });

      const outcomeButtons = outcomeLegend.getByRole("button");
      const sourceButtons = sourceLegend.getByRole("button");
      await browserExpect(outcomeButtons).toHaveCount(5);
      await browserExpect(sourceButtons).toHaveCount(2);

      for (const button of await outcomeButtons.all()) {
        await browserExpect(button).toHaveAttribute("aria-pressed", "true");
      }
      for (const button of await sourceButtons.all()) {
        await browserExpect(button).toHaveAttribute("aria-pressed", "true");
      }

      // Tab to the first outcome button ("Both aligned"), then Tab to "DKIM aligned only".
      const firstButton = outcomeLegend.getByRole("button", { name: "Both aligned" });
      const secondButton = outcomeLegend.getByRole("button", { name: "DKIM aligned only" });
      await page.keyboard.press("Tab");
      await browserExpect(firstButton).toBeFocused();
      const focusStyle = await firstButton.evaluate((el) => {
        const s = getComputedStyle(el);
        return {
          outlineStyle: s.outlineStyle,
          outlineWidth: Number.parseFloat(s.outlineWidth),
        };
      });
      expect(focusStyle.outlineStyle).not.toBe("none");
      expect(focusStyle.outlineWidth).toBeGreaterThan(0);

      await page.keyboard.press("Tab");
      await browserExpect(secondButton).toBeFocused();

      // Toggle off with Enter.
      await page.keyboard.press("Enter");
      await browserExpect(secondButton).toHaveAttribute("aria-pressed", "false");

      const afterHideOutcome = await page.evaluate(() => {
        const imgs = [
          ...document.querySelectorAll(
            '[data-v2-report-charts="alignment-and-source"] [role="img"]',
          ),
        ];
        return imgs[0]?.getAttribute("aria-label") ?? "";
      });
      expect(afterHideOutcome).not.toContain("DKIM aligned only");
      expect(afterHideOutcome).toContain("Both aligned");

      // Focus first source legend button and toggle off with Space.
      const sourceButton = sourceLegend.getByRole("button", { name: "192.0.2.10" });
      await sourceButton.focus();
      await browserExpect(sourceButton).toBeFocused();
      await page.keyboard.press("Space");
      await browserExpect(sourceButton).toHaveAttribute("aria-pressed", "false");

      const afterHideSource = await page.evaluate(() => {
        const imgs = [
          ...document.querySelectorAll(
            '[data-v2-report-charts="alignment-and-source"] [role="img"]',
          ),
        ];
        return imgs[1]?.getAttribute("aria-label") ?? "";
      });
      expect(afterHideSource).not.toContain("192.0.2.10");
      expect(afterHideSource).toContain("192.0.2.11");

      // Switch data-theme to dark and verify toggled state persists in both buttons and charts.
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme", "dark");
      });
      await page.waitForTimeout(100);

      await browserExpect(secondButton).toHaveAttribute("aria-pressed", "false");
      await browserExpect(sourceButton).toHaveAttribute("aria-pressed", "false");
      const afterThemeSwitch = await page.evaluate(() => {
        const imgs = [
          ...document.querySelectorAll(
            '[data-v2-report-charts="alignment-and-source"] [role="img"]',
          ),
        ];
        return {
          outcomeAria: imgs[0]?.getAttribute("aria-label") ?? "",
          sourceAria: imgs[1]?.getAttribute("aria-label") ?? "",
        };
      });
      expect(afterThemeSwitch.outcomeAria).not.toContain("DKIM aligned only");
      expect(afterThemeSwitch.sourceAria).not.toContain("192.0.2.10");

      // Restore with Space.
      await secondButton.focus();
      await page.keyboard.press("Space");
      await browserExpect(secondButton).toHaveAttribute("aria-pressed", "true");
    });
  }, 30_000);

  it.each(["light", "dark"])(
    "renders source legend swatches matching series colors for 3 sources and color+decal for 6 sources in %s mode",
    async (theme) => {
      const expectedPalette = Object.values(chartPaletteForTheme(theme));

      await withChartPage("/reports-three", { theme }, async (page) => {
        const three = await page.evaluate((palette) => {
          const probe = document.createElement("span");
          document.body.append(probe);
          const normalize = (value) => {
            probe.style.color = value;
            return getComputedStyle(probe).color;
          };
          const expectedColors = palette.slice(0, 3).map(normalize);
          probe.remove();

          const legend = document.querySelector('[aria-label="Top sending sources legend"]');
          const swatches = [...(legend?.querySelectorAll("[data-source-swatch]") ?? [])];
          const buttons = [...(legend?.querySelectorAll("button") ?? [])];
          const sourceSvg = document
            .querySelector('[aria-label="Top sending sources chart"]')
            ?.querySelector("svg");
          const barFills = [...(sourceSvg?.querySelectorAll("path") ?? [])]
            .map((path) => path.getAttribute("fill"))
            .filter((fill) => typeof fill === "string" && !fill.startsWith("url("))
            .map((fill) => {
              const p = document.createElement("span");
              p.style.color = fill;
              document.body.append(p);
              const color = getComputedStyle(p).color;
              p.remove();
              return color;
            });

          return {
            expectedColors,
            buttonTexts: buttons.map((button) => button.textContent?.trim()),
            swatchColors: swatches.map((swatch) => getComputedStyle(swatch).backgroundColor),
            swatchImages: swatches.map((swatch) => getComputedStyle(swatch).backgroundImage),
            barFills,
          };
        }, expectedPalette);

        expect(three.buttonTexts).toEqual(["192.0.2.10", "192.0.2.11", "192.0.2.12"]);
        expect(three.swatchColors).toEqual(three.expectedColors);
        expect(three.swatchImages.every((img) => img === "none")).toBe(true);
        expect(three.barFills).toEqual(expect.arrayContaining(three.expectedColors));
      });

      await withChartPage("/reports-six", { theme }, async (page) => {
        const six = await page.evaluate((palette) => {
          const probe = document.createElement("span");
          document.body.append(probe);
          const normalize = (value) => {
            probe.style.color = value;
            return getComputedStyle(probe).color;
          };
          const expectedColors = palette.map(normalize);
          probe.remove();

          const legend = document.querySelector('[aria-label="Top sending sources legend"]');
          const swatches = [...(legend?.querySelectorAll("[data-source-swatch]") ?? [])];
          const buttons = [...(legend?.querySelectorAll("button") ?? [])];
          const sourceSvg = document
            .querySelector('[aria-label="Top sending sources chart"]')
            ?.querySelector("svg");
          const patterns = [...(sourceSvg?.querySelectorAll("defs pattern") ?? [])].map((pattern) =>
            JSON.stringify({
              width: pattern.getAttribute("width"),
              height: pattern.getAttribute("height"),
              transform: pattern.getAttribute("patternTransform"),
              inner: pattern.innerHTML.trim(),
            }),
          );

          return {
            expectedColors,
            buttonTexts: buttons.map((button) => button.textContent?.trim()),
            swatchColors: swatches.map((swatch) => getComputedStyle(swatch).backgroundColor),
            swatchImages: swatches.map((swatch) => getComputedStyle(swatch).backgroundImage),
            distinctPatternCount: new Set(patterns).size,
          };
        }, expectedPalette);

        expect(six.buttonTexts).toEqual([
          "192.0.2.10",
          "192.0.2.11",
          "192.0.2.12",
          "192.0.2.13",
          "192.0.2.14",
          "192.0.2.15",
        ]);
        expect(six.swatchColors).toEqual(six.expectedColors);
        expect(six.swatchImages.every((img) => img !== "none")).toBe(true);
        expect(new Set(six.swatchImages).size).toBe(6);
        expect(six.distinctPatternCount).toBe(6);

        const fourthButton = page
          .getByRole("group", { name: "Top sending sources legend" })
          .getByRole("button", { name: "192.0.2.13" });
        await fourthButton.focus();
        await page.keyboard.press("Enter");
        await browserExpect(fourthButton).toHaveAttribute("aria-pressed", "false");
        const ariaAfterToggle = await page.evaluate(() => {
          const imgs = [
            ...document.querySelectorAll(
              '[data-v2-report-charts="alignment-and-source"] [role="img"]',
            ),
          ];
          return imgs[1]?.getAttribute("aria-label") ?? "";
        });
        expect(ariaAfterToggle).not.toContain("192.0.2.13");
        expect(ariaAfterToggle).toContain("192.0.2.14");
      });
    },
    30_000,
  );
});

const fixture = `
import { createRoot } from "react-dom/client";
import { Chart } from "./src/client/chart.jsx";
import ReportCharts, { buildAlignmentOutcomeOption } from "./src/client/report-charts.jsx";

const alignment = {
  buckets: [
    { key: "both", messageCount: 20 },
    { key: "dkim-only", messageCount: 10 },
    { key: "spf-only", messageCount: 8 },
    { key: "neither", messageCount: 6 },
    { key: "unknown", messageCount: 4 },
  ],
};

const sourceVolume = {
  rows: [
    { sourceIp: "192.0.2.10", totalMessages: 30 },
    { sourceIp: "192.0.2.11", totalMessages: 18 },
  ],
};

const threeSources = {
  rows: [
    { sourceIp: "192.0.2.10", totalMessages: 30 },
    { sourceIp: "192.0.2.11", totalMessages: 18 },
    { sourceIp: "192.0.2.12", totalMessages: 12 },
  ],
};

const sixSources = {
  rows: [
    { sourceIp: "192.0.2.10", totalMessages: 30 },
    { sourceIp: "192.0.2.11", totalMessages: 25 },
    { sourceIp: "192.0.2.12", totalMessages: 20 },
    { sourceIp: "192.0.2.13", totalMessages: 15 },
    { sourceIp: "192.0.2.14", totalMessages: 10 },
    { sourceIp: "192.0.2.15", totalMessages: 5 },
  ],
};

function App() {
  if (location.pathname === "/chart-aria") {
    return (
      <Chart
        label="Interactive test chart"
        palette="outcome"
        option={buildAlignmentOutcomeOption(alignment.buckets)}
        controls={<button type="button">Custom toggle</button>}
      />
    );
  }
  if (location.pathname === "/reports-three") {
    return <ReportCharts alignment={alignment} sourceVolume={threeSources} />;
  }
  if (location.pathname === "/reports-six") {
    return <ReportCharts alignment={alignment} sourceVolume={sixSources} />;
  }
  return <ReportCharts alignment={alignment} sourceVolume={sourceVolume} />;
}

createRoot(document.getElementById("root")).render(<App />);
`;
