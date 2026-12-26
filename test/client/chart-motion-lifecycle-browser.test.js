import { readFileSync } from "node:fs";
import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let browser;
let script;

const echartsTelemetryPlugin = {
  name: "echarts-telemetry",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^echarts\/core$/ }, async (args) => {
      if (args.pluginData?.bypass) return null;
      return { path: "echarts-core-proxy", namespace: "echarts-telemetry" };
    });
    pluginBuild.onLoad({ filter: /.*/, namespace: "echarts-telemetry" }, async () => {
      const resolved = await pluginBuild.resolve("echarts/core", {
        resolveDir: process.cwd(),
        kind: "import-statement",
        pluginData: { bypass: true },
      });
      if (resolved.errors.length > 0) {
        return { errors: resolved.errors };
      }
      return {
        resolveDir: process.cwd(),
        loader: "js",
        contents: `
        import * as realEcharts from ${JSON.stringify(resolved.path)};
        export * from ${JSON.stringify(resolved.path)};
        export function init(...args) {
          const instance = realEcharts.init(...args);
          const record = {
            themeColor: args[1]?.color ?? null,
            textColor: args[1]?.textStyle?.color ?? null,
            disposed: 0,
            setOptionCalls: [],
          };
          globalThis.__echartsInstances ??= [];
          globalThis.__echartsInstances.push(record);
          const originalSetOption = instance["setOption"];
          const originalDispose = instance["dispose"];
          instance["setOption"] = (option, opts) => {
            record.setOptionCalls.push({
              animation: option?.animation,
              animationDuration: option?.animationDuration,
            });
            return Reflect.apply(originalSetOption, instance, [option, opts]);
          };
          instance["dispose"] = () => {
            record.disposed += 1;
            return Reflect.apply(originalDispose, instance, []);
          };
          return instance;
        }
      `,
      };
    });
  },
};

beforeAll(async () => {
  const result = await build({
    stdin: { contents: fixture, loader: "jsx", resolveDir: process.cwd() },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    plugins: [echartsTelemetryPlugin],
    define: { "process.env.NODE_ENV": '"development"' },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => browser?.close());

async function withChartPage(path, { reducedMotion = "no-preference", theme = "light" } = {}, run) {
  const page = await browser.newPage();
  try {
    await page.emulateMedia({ colorScheme: theme, reducedMotion });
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
    await page.waitForFunction(
      (expectedCount) =>
        (globalThis.__echartsInstances?.length ?? 0) >= expectedCount &&
        document.querySelectorAll("svg").length >= expectedCount,
      path === "/reports" ? 2 : 1,
      { timeout: 5000 },
    );
    await run(page);
  } finally {
    await page.close();
  }
}

describe("chart reduced motion and instance lifecycle (#13)", () => {
  it("passes animation: false and animationDuration: 0 when prefers-reduced-motion: reduce is active on open", async () => {
    for (const path of ["/reports", "/compliance"]) {
      await withChartPage(path, { reducedMotion: "reduce" }, async (page) => {
        const calls = await page.evaluate(() =>
          globalThis.__echartsInstances.map((entry) => entry.setOptionCalls.at(-1)),
        );
        expect(calls.length).toBe(path === "/reports" ? 2 : 1);
        for (const call of calls) {
          expect(call.animation).toBe(false);
          expect(call.animationDuration).toBe(0);
        }
      });
    }
  }, 30_000);

  it("does not reinitialize, dispose, or call setOption when ReportCharts or ComplianceTrend rerenders with unchanged data props", async () => {
    for (const path of ["/reports", "/compliance"]) {
      await withChartPage(path, {}, async (page) => {
        const before = await page.evaluate(() =>
          globalThis.__echartsInstances.map((entry) => ({
            disposed: entry.disposed,
            setOptionCount: entry.setOptionCalls.length,
          })),
        );

        await page.getByRole("button", { name: "Rerender unchanged" }).click();
        await browserExpect(page.getByTestId("render-tick")).toHaveText("1");

        const after = await page.evaluate(() =>
          globalThis.__echartsInstances.map((entry) => ({
            disposed: entry.disposed,
            setOptionCount: entry.setOptionCalls.length,
          })),
        );
        expect(after).toEqual(before);
      });
    }
  }, 30_000);

  it("calls setOption on the existing instance without disposing the SVG when data props update", async () => {
    for (const path of ["/reports", "/compliance"]) {
      await withChartPage(path, {}, async (page) => {
        await page.evaluate(() => {
          globalThis.__initialSvgs = [...document.querySelectorAll("svg")];
        });
        const beforeCount = await page.evaluate(() => globalThis.__echartsInstances.length);

        await page.getByRole("button", { name: "Update data" }).click();
        await browserExpect(page.getByTestId("data-version")).toHaveText("2");

        const state = await page.evaluate(() => ({
          instanceCount: globalThis.__echartsInstances.length,
          disposedCounts: globalThis.__echartsInstances.map((entry) => entry.disposed),
          setOptionCounts: globalThis.__echartsInstances.map(
            (entry) => entry.setOptionCalls.length,
          ),
          sameSvgs: [...document.querySelectorAll("svg")].every(
            (svg, index) => svg === globalThis.__initialSvgs[index],
          ),
        }));

        expect(state.instanceCount).toBe(beforeCount);
        expect(state.disposedCounts.every((count) => count === 0)).toBe(true);
        expect(state.setOptionCounts.every((count) => count === 2)).toBe(true);
        expect(state.sameSvgs).toBe(true);
      });
    }
  }, 30_000);

  it("updates reduced motion live via matchMedia change events without disposing the chart", async () => {
    await withChartPage("/compliance", { reducedMotion: "no-preference" }, async (page) => {
      const initialCall = await page.evaluate(() =>
        globalThis.__echartsInstances[0].setOptionCalls.at(-1),
      );
      expect(initialCall.animationDuration).toBe(200);
      expect(initialCall.animation).not.toBe(false);

      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForFunction(
        () => globalThis.__echartsInstances[0].setOptionCalls.at(-1)?.animation === false,
        undefined,
        { timeout: 3000 },
      );

      const reducedState = await page.evaluate(() => ({
        instances: globalThis.__echartsInstances.length,
        disposed: globalThis.__echartsInstances[0].disposed,
        lastCall: globalThis.__echartsInstances[0].setOptionCalls.at(-1),
      }));
      expect(reducedState.instances).toBe(1);
      expect(reducedState.disposed).toBe(0);
      expect(reducedState.lastCall.animation).toBe(false);
      expect(reducedState.lastCall.animationDuration).toBe(0);

      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.waitForFunction(
        () => globalThis.__echartsInstances[0].setOptionCalls.at(-1)?.animation !== false,
        undefined,
        { timeout: 3000 },
      );
      const restored = await page.evaluate(() => ({
        instances: globalThis.__echartsInstances.length,
        disposed: globalThis.__echartsInstances[0].disposed,
        lastCall: globalThis.__echartsInstances[0].setOptionCalls.at(-1),
      }));
      expect(restored.instances).toBe(1);
      expect(restored.disposed).toBe(0);
      expect(restored.lastCall.animationDuration).toBe(200);
    });
  }, 30_000);

  it("reinitializes with updated theme tokens and reapplies current option and reduced-motion overrides on data-theme or palette changes", async () => {
    await withChartPage("/palette", { reducedMotion: "reduce", theme: "light" }, async (page) => {
      const lightTextColor = await page.evaluate(() => globalThis.__echartsInstances[0].textColor);

      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme", "dark");
      });
      await page.waitForFunction(() => globalThis.__echartsInstances.length >= 2, undefined, {
        timeout: 3000,
      });

      const afterTheme = await page.evaluate(() => ({
        disposedFirst: globalThis.__echartsInstances[0].disposed,
        darkTextColor: globalThis.__echartsInstances[1].textColor,
        reappliedCall: globalThis.__echartsInstances[1].setOptionCalls.at(-1),
      }));
      expect(afterTheme.disposedFirst).toBe(1);
      expect(afterTheme.darkTextColor).not.toBe(lightTextColor);
      expect(afterTheme.reappliedCall.animation).toBe(false);
      expect(afterTheme.reappliedCall.animationDuration).toBe(0);

      await page.getByRole("button", { name: "Switch palette" }).click();
      await page.waitForFunction(() => globalThis.__echartsInstances.length >= 3, undefined, {
        timeout: 3000,
      });

      const afterPalette = await page.evaluate(() => ({
        disposedSecond: globalThis.__echartsInstances[1].disposed,
        thirdThemeColor: globalThis.__echartsInstances[2].themeColor,
        secondThemeColor: globalThis.__echartsInstances[1].themeColor,
        reappliedCall: globalThis.__echartsInstances[2].setOptionCalls.at(-1),
      }));
      expect(afterPalette.disposedSecond).toBe(1);
      expect(afterPalette.thirdThemeColor).not.toEqual(afterPalette.secondThemeColor);
      expect(afterPalette.reappliedCall.animation).toBe(false);
      expect(afterPalette.reappliedCall.animationDuration).toBe(0);
    });
  }, 30_000);
});

const fixture = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Chart } from "./src/client/chart.jsx";
import ComplianceTrend from "./src/client/compliance-trend.jsx";
import ReportCharts from "./src/client/report-charts.jsx";

const initialAlignment = {
  buckets: [
    { key: "both", messageCount: 12 },
    { key: "dkim-only", messageCount: 4 },
    { key: "spf-only", messageCount: 3 },
    { key: "neither", messageCount: 2 },
    { key: "unknown", messageCount: 1 },
  ],
};
const updatedAlignment = {
  buckets: [
    { key: "both", messageCount: 20 },
    { key: "dkim-only", messageCount: 5 },
  ],
};
const initialSourceVolume = {
  rows: [
    { sourceIp: "192.0.2.10", totalMessages: 14 },
    { sourceIp: "192.0.2.11", totalMessages: 8 },
  ],
};
const updatedSourceVolume = {
  rows: [
    { sourceIp: "192.0.2.10", totalMessages: 22 },
    { sourceIp: "192.0.2.12", totalMessages: 9 },
  ],
};
const initialPoints = [
  { date: "2026-08-17", gap: false, alignedPassMessages: 8, totalMessages: 10, alignedPassRate: 80 },
  { date: "2026-08-18", gap: false, alignedPassMessages: 9, totalMessages: 10, alignedPassRate: 90 },
];
const updatedPoints = [
  { date: "2026-08-17", gap: false, alignedPassMessages: 7, totalMessages: 10, alignedPassRate: 70 },
  { date: "2026-08-18", gap: false, alignedPassMessages: 10, totalMessages: 10, alignedPassRate: 100 },
];
const staticOption = {
  animationDuration: 200,
  xAxis: { type: "category", data: ["A"] },
  yAxis: { type: "value", min: 0 },
  series: [{ name: "Series A", type: "bar", data: [5] }],
};

function App() {
  const [tick, setTick] = useState(0);
  const [version, setVersion] = useState(1);
  const [palette, setPalette] = useState("identity");
  const alignment = version === 1 ? initialAlignment : updatedAlignment;
  const sourceVolume = version === 1 ? initialSourceVolume : updatedSourceVolume;
  const points = version === 1 ? initialPoints : updatedPoints;

  return (
    <div>
      <span data-testid="render-tick">{tick}</span>
      <span data-testid="data-version">{version}</span>
      <button type="button" onClick={() => setTick((n) => n + 1)}>Rerender unchanged</button>
      <button type="button" onClick={() => setVersion((n) => n + 1)}>Update data</button>
      <button type="button" onClick={() => setPalette((p) => (p === "identity" ? "accent" : "identity"))}>Switch palette</button>
      {location.pathname === "/reports" ? (
        <ReportCharts alignment={alignment} sourceVolume={sourceVolume} />
      ) : location.pathname === "/compliance" ? (
        <ComplianceTrend points={points} rangeDays={7} onRangeChange={() => {}} />
      ) : (
        <Chart option={staticOption} label="Palette test chart" palette={palette} />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
`;
