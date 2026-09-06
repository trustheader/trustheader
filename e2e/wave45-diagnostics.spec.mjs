import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedDiagnosticsV2 = readDiagnosticsV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Diagnostics retains its accessible pipeline evidence in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    /** @type {string[]} */
    const apiRequests = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/v1/")) apiRequests.push(request.method());
    });
    const diagnosticsResponse = await page.request.get("/api/v1/diagnostics", {
      headers: { accept: "application/json", ...accessHeaders },
    });
    expect(diagnosticsResponse.ok()).toBe(true);
    const populatedCounts = populatedDiagnosticCounts(await diagnosticsResponse.json());
    const response = await page.goto("/diagnostics", { waitUntil: "domcontentloaded" });
    expect(response?.ok()).toBe(true);

    const screen = page.locator('[data-screen="diagnostics"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    // The V2 marker may sit on the screen itself, so find it from the page rather than below it.
    const marker = page.locator('[data-v2-list="diagnostics"]');
    if (expectedDiagnosticsV2 === true) await expect(marker).toHaveCount(1);
    if (expectedDiagnosticsV2 === false) await expect(marker).toHaveCount(0);

    const v2Screen = expectedDiagnosticsV2 === false ? screen : marker;
    await expect(v2Screen.getByRole("heading", { name: "Diagnostics", exact: true })).toBeVisible();
    for (const count of populatedCounts) {
      await expect(
        v2Screen.getByText(count.toLocaleString("en-GB"), { exact: true }).first(),
      ).toBeVisible();
    }
    await expect(
      v2Screen.getByRole("tablist", { name: "Pipeline throughput grouping" }),
    ).toBeVisible();
    await v2Screen.getByRole("tab", { name: "By domain", exact: true }).click();
    await expect(v2Screen.getByRole("tab", { name: "By domain", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const tables = v2Screen.locator("table:visible");
    const tableCount = await tables.count();
    expect(tableCount, "Diagnostics must retain its event and throughput tables").toBeGreaterThan(
      0,
    );
    expect(await tables.locator("caption").count()).toBe(tableCount);
    expect(
      await tables
        .locator("th")
        .evaluateAll((nodes) => nodes.every((node) => node.hasAttribute("scope"))),
    ).toBe(true);

    const tableWrappers = v2Screen.locator(
      expectedDiagnosticsV2 === false
        ? ".table-scroll:visible"
        : '[role="region"][tabindex="0"]:visible:has(table:visible)',
    );
    const tableWrapperCount = await tableWrappers.count();
    expect(
      tableWrapperCount,
      "Visible diagnostics tables need focusable scroll wrappers",
    ).toBeGreaterThan(0);
    // The grouping tab was clicked above; switch to keyboard modality before testing its outline.
    await page.keyboard.press("Tab");
    for (let index = 0; index < tableWrapperCount; index += 1) {
      const region = tableWrappers.nth(index);
      await region.focus();
      await expect(region).toBeFocused();
      const focus = await focusAppearance(region);
      expect
        .soft(focus.visible, "Diagnostics table wrappers need a visible focus indicator")
        .toBe(true);
      expect
        .soft(focus.contrast, "Diagnostics focus indicator must meet WCAG non-text contrast")
        .toBeGreaterThanOrEqual(3);
    }

    const readableText = await textContrast(v2Screen);
    expect(readableText.length, "Diagnostics must have readable text").toBeGreaterThan(0);
    for (const contrast of readableText) {
      expect
        .soft(contrast.ratio, `Diagnostics AA: ${JSON.stringify(contrast)}`)
        .toBeGreaterThanOrEqual(4.5);
    }

    const geometry = await page.evaluate(() => ({
      innerWidth: globalThis.innerWidth,
      scrollWidth: globalThis.document.documentElement.scrollWidth,
    }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.innerWidth);
    await expect.poll(() => apiRequests.length).toBeGreaterThan(0);
    expect(apiRequests.every((method) => method === "GET")).toBe(true);
  });
}

/** @param {unknown} body */
function populatedDiagnosticCounts(body) {
  if (!isRecord(body) || !isRecord(body.data) || !isRecord(body.data.diagnostics)) {
    throw new Error("Diagnostics totals are missing from the live response.");
  }
  const totals = body.data.diagnostics.totals;
  if (!isRecord(totals)) throw new Error("Diagnostics totals are missing from the live response.");
  const unresolved = totals.activeUnresolvedPayloads;
  if (!isRecord(unresolved))
    throw new Error("Diagnostics unresolved totals are missing from the live response.");
  const values = [
    totals.tenantAttributedReceivedPayloads,
    totals.payloadsWithAcceptedReportChildren,
    totals.acceptedReportChildren,
    totals.resolvedClassificationRecords,
    unresolved.currentWindow,
  ];
  if (
    !values.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  ) {
    throw new Error("Diagnostics totals must provide exactly five measured non-negative counters.");
  }
  return values.map(Number);
}

/** @param {import("@playwright/test").Locator} locator */
async function focusAppearance(locator) {
  return locator.evaluate((element) => {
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
    const style = globalThis.getComputedStyle(element);
    const background = effectiveBackground(
      Number.parseFloat(style.outlineOffset) > 0 ? (element.parentElement ?? element) : element,
    );
    return {
      contrast: contrastRatio(style.outlineColor, background),
      visible: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0,
    };
  });
}

/** @param {import("@playwright/test").Locator} locator */
async function textContrast(locator) {
  return locator
    .locator("h1, h2, p, label, th, td, dt, dd, summary, select, code, span")
    .evaluateAll((nodes) => {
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
      return nodes
        .filter((node) => {
          const bounds = node.getBoundingClientRect();
          return node.textContent?.trim() && bounds.width > 0 && bounds.height > 0;
        })
        .map((node) => ({
          tag: node.tagName,
          classes: node.getAttribute("class"),
          foreground: globalThis.getComputedStyle(node).color,
          background: effectiveBackground(node),
          ratio: contrastRatio(globalThis.getComputedStyle(node).color, effectiveBackground(node)),
        }));
    });
}

function readDiagnosticsV2Expectation() {
  const value = process.env.WAVE45_EXPECT_DIAGNOSTICS_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_DIAGNOSTICS_V2 must be 0 or 1 when supplied.");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
