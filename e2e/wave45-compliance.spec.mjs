import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedComplianceV2 = readComplianceV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Compliance evidence retains loaded, accessible controls in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    /** @type {string[]} */
    const requests = [];
    /** @type {number[]} */
    const responses = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() === "GET" && url.pathname === "/api/v1/compliance-evidence") {
        requests.push(url.searchParams.get("at") ?? "missing");
      }
    });
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (response.request().method() === "GET" && url.pathname === "/api/v1/compliance-evidence") {
        responses.push(response.status());
      }
    });

    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    const response = await page.goto("/compliance", { waitUntil: "domcontentloaded" });
    expect(response?.ok()).toBe(true);

    const surface = page.locator('section[aria-label="Compliance evidence"]');
    await expect(surface).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const marker = page.locator('[data-v2-list="compliance"]');
    if (expectedComplianceV2) {
      await expect(marker).toHaveCount(1);
      await expect(marker).toHaveAttribute("data-v2-list", "compliance");
    } else {
      await expect(marker).toHaveCount(0);
    }

    const evidence = surface.locator('[data-screen="compliance-evidence"]');
    await expect(evidence).toBeVisible();
    await expect.poll(() => requests.length).toBe(1);
    await expect.poll(() => responses).toEqual([200]);
    expect(requests[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);

    const table = evidence.getByRole("table", {
      name: "Named control mappings and current evidence",
    });
    await expect(table).toBeVisible();
    await expect(table.locator("tbody tr").first()).toBeVisible();
    expect(await table.locator("caption").count()).toBe(1);
    expect(
      await table
        .locator("th")
        .evaluateAll((nodes) => nodes.every((node) => node.hasAttribute("scope"))),
    ).toBe(true);
    await expect(evidence.getByText("does not certify compliance", { exact: false })).toBeVisible();

    const dateInput = surface.getByLabel("Evidence point", { exact: true });
    const loadButton = surface.getByRole("button", { name: "Load evidence point", exact: true });
    const downloadButton = surface.getByRole("button", {
      name: "Download evidence pack",
      exact: true,
    });
    for (const control of [dateInput, loadButton, downloadButton]) {
      await control.focus();
      await expect(control).toBeFocused();
      const focus = await focusAppearance(control);
      expect(focus.visible, "Compliance controls need a visible focus indicator").toBe(true);
      expect(
        focus.contrast,
        "Compliance control focus indicators must meet WCAG non-text contrast",
      ).toBeGreaterThanOrEqual(3);
    }

    const tableRegions = evidence.locator('[role="region"]');
    if (expectedComplianceV2) {
      await expect(tableRegions).toHaveCount(1);
      const tableRegion = tableRegions.first();
      await tableRegion.focus();
      await expect(tableRegion).toBeFocused();
      const focus = await focusAppearance(tableRegion);
      expect(focus.visible, "The compliance table region needs a visible focus indicator").toBe(
        true,
      );
      expect(
        focus.contrast,
        "The compliance table focus indicator must meet WCAG non-text contrast",
      ).toBeGreaterThanOrEqual(3);
      const measurement = await tableRegion.evaluate((node) => {
        const parentWidth = node.parentElement?.getBoundingClientRect().width ?? 0;
        return {
          clientWidth: node.clientWidth,
          parentWidth,
          scrollWidth: node.scrollWidth,
          width: node.getBoundingClientRect().width,
        };
      });
      expect(measurement.clientWidth).toBeGreaterThan(0);
      expect(measurement.width).toBeLessThanOrEqual(measurement.parentWidth + 1);
      expect(measurement.scrollWidth).toBeGreaterThanOrEqual(measurement.clientWidth);
    } else {
      await expect(tableRegions).toHaveCount(0);
    }

    const download = page.waitForEvent("download");
    await downloadButton.click();
    expect((await download).suggestedFilename()).toMatch(/compliance-evidence-.*\.json/u);
    await expect(surface.getByRole("status").last()).toHaveText("Evidence pack download started.");
    expect(requests).toHaveLength(1);

    const readableText = await textContrast(surface);
    expect(readableText.length, "Compliance evidence must have readable text").toBeGreaterThan(0);
    for (const contrast of readableText) {
      expect(
        contrast,
        "Compliance evidence text must meet WCAG AA contrast",
      ).toBeGreaterThanOrEqual(4.5);
    }

    const wrapping = await surface
      .locator("h1, h2, h3, p, label, button, input, th, td, dt, dd, code, a, time")
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => {
            const bounds = node.getBoundingClientRect();
            return (
              (node.textContent?.trim() || node.matches("input")) &&
              bounds.width > 0 &&
              bounds.height > 0
            );
          })
          .map((node) => {
            const bounds = node.getBoundingClientRect();
            const parentWidth = node.parentElement?.getBoundingClientRect().width ?? 0;
            return { parentWidth, width: bounds.width };
          }),
      );
    for (const measurement of wrapping) {
      expect(measurement.width).toBeLessThanOrEqual(measurement.parentWidth + 1);
    }

    const pageGeometry = await page.evaluate(() => ({
      innerWidth: globalThis.innerWidth,
      scrollWidth: globalThis.document.documentElement.scrollWidth,
    }));
    expect(
      pageGeometry.scrollWidth,
      "Compliance evidence must not overflow the document horizontally",
    ).toBeLessThanOrEqual(pageGeometry.innerWidth);
  });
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
    /**
     * @param {string} foreground
     * @param {string} background
     */
    const contrastRatio = (foreground, background) => {
      const first = relativeLuminance(foreground);
      const second = relativeLuminance(background);
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };
    const style = globalThis.getComputedStyle(element);
    return {
      contrast: contrastRatio(
        style.outlineColor,
        effectiveBackground(
          Number.parseFloat(style.outlineOffset) > 0 ? (element.parentElement ?? element) : element,
        ),
      ),
      visible: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0,
    };
  });
}

/** @param {import("@playwright/test").Locator} locator */
async function textContrast(locator) {
  return locator
    .locator("h1, h2, h3, p, label, button, input, th, td, dt, dd, code, a, time")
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
      /**
       * @param {string} foreground
       * @param {string} background
       */
      const contrastRatio = (foreground, background) => {
        const first = relativeLuminance(foreground);
        const second = relativeLuminance(background);
        return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
      };
      return nodes
        .filter((node) => {
          const bounds = node.getBoundingClientRect();
          return (
            (node.textContent?.trim() || node.matches("input")) &&
            bounds.width > 0 &&
            bounds.height > 0
          );
        })
        .map((node) =>
          contrastRatio(globalThis.getComputedStyle(node).color, effectiveBackground(node)),
        );
    });
}

function readComplianceV2Expectation() {
  const value = process.env.WAVE45_EXPECT_COMPLIANCE_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_COMPLIANCE_V2 must be 0 or 1 when supplied.");
}
