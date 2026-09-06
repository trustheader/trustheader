import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedAccessV2 = readAccessV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Registration preserves populated operator data in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await configureAppearance(page, theme, viewport);
    const registrationResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === "/api/v1/registration",
    );
    const navigation = await page.goto("/registration", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);

    const response = await registrationResponse;
    expect(response.status(), "Registration must remain readable to this operator.").toBe(200);
    /** @type {unknown} */
    const responseBody = await response.json();
    const registrations = registrationRows(responseBody);
    expect(registrations, "Registration proof needs populated live rows.").not.toBeNull();
    expect(registrations?.length).toBeGreaterThan(0);

    const screen = page.getByRole("region", { name: "Registrations", exact: true });
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(screen.getByRole("heading", { name: "Registrations", exact: true })).toBeVisible();
    await expect(page.getByText("Loading registration state…", { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Registration data could not load", exact: true }),
    ).toHaveCount(0);
    const marker = page.locator('[data-v2-list="registration"]');
    await expectAccessMarker(marker, "registration");
    if (expectedAccessV2) {
      const portfolio = page.getByRole("table", { name: "Registration portfolio", exact: true });
      await expect(portfolio.locator("tbody tr").first()).toBeVisible();
      expect(await portfolio.locator("tbody tr").count()).toBeGreaterThan(0);
    } else {
      const portfolio = screen.getByRole("list", { name: "Registration portfolio", exact: true });
      await expect(portfolio.getByRole("listitem").first()).toBeVisible();
    }
    await expectReadableText(screen, "Registration");
    if (expectedAccessV2) {
      const focusTarget = page.getByRole("region", {
        name: "Registration portfolio",
        exact: true,
      });
      await expectFocusAppearance(focusTarget, "Registration portfolio");
    }
    await expectDocumentWithinViewport(page, "Registration");
  });

  test(`Roles preserves the staging administrator view in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await configureAppearance(page, theme, viewport);
    const rolesResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === "/api/v1/roles",
    );
    const navigation = await page.goto("/roles", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);

    const response = await rolesResponse;
    expect(response.status(), "Staging roles must remain readable to its configured admin.").toBe(
      200,
    );
    /** @type {unknown} */
    const responseBody = await response.json();
    const roles = roleState(responseBody);
    expect(roles, "Roles proof needs a valid configured-admin response.").not.toBeNull();
    expect(roles?.currentIdentity.role).toBe("admin");
    expect(roles?.currentIdentity.source).toBe("configured-admin");
    expect(roles?.assignments.length).toBe(1);

    const screen = page.getByRole("region", { name: "Access and roles", exact: true });
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(
      screen.getByRole("heading", { name: "Access and roles", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Loading access roles…", { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Access roles could not load", exact: true }),
    ).toHaveCount(0);
    const assignments = screen.getByRole("table", {
      name: "Persisted identity roles",
      exact: true,
    });
    await expect(assignments.locator("tbody tr").first()).toBeVisible();
    expect(await assignments.locator("tbody tr").count()).toBe(1);

    const marker = page.locator('[data-v2-list="roles"]');
    await expectAccessMarker(marker, "roles");
    await expectReadableText(screen, "Roles");
    await expectFocusAppearance(
      screen.getByRole("combobox", { name: "Role", exact: true }),
      "Roles editor",
    );
    await expectDocumentWithinViewport(page, "Roles");
  });

  test(`Relay preserves the staging empty credential collection in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await configureAppearance(page, theme, viewport);
    const relayResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === "/api/v1/relay",
    );
    const navigation = await page.goto("/relay", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);

    const response = await relayResponse;
    expect(response.status(), "Staging relay must remain readable to its configured admin.").toBe(
      200,
    );
    /** @type {unknown} */
    const responseBody = await response.json();
    const credentials = relayCredentials(responseBody);
    expect(credentials, "Relay proof needs a valid credential collection.").not.toBeNull();
    expect(credentials?.length).toBe(0);

    const screen = page.locator('[data-screen="relay"]');
    await expect(screen.getByRole("heading", { name: "Secure relay", exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(screen.getByText("Loading relay credentials", { exact: true })).toHaveCount(0);
    await expect(
      screen.getByRole("heading", { name: "Relay is unavailable", exact: true }),
    ).toHaveCount(0);
    await expect(
      screen.getByRole("heading", { name: "No relay credentials", exact: true }),
    ).toBeVisible();
    const editor = screen.getByRole("region", { name: "Issue credential", exact: true });
    await expect(
      editor.getByRole("button", { name: "Issue credential", exact: true }),
    ).toBeVisible();

    const marker = page.locator('[data-v2-list="relay"]');
    await expectAccessMarker(marker, "relay");
    await expectReadableText(screen, "Relay");
    await expectFocusAppearance(
      editor.getByRole("textbox", { name: "Sending domain", exact: true }),
      "Relay editor",
    );
    await expectDocumentWithinViewport(page, "Relay");
  });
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

/**
 * @param {import("@playwright/test").Locator} marker
 * @param {"registration" | "roles" | "relay"} name
 */
async function expectAccessMarker(marker, name) {
  if (expectedAccessV2) {
    await expect(marker).toHaveCount(1);
    await expect(marker).toHaveAttribute("data-v2-list", name);
  } else {
    await expect(marker).toHaveCount(0);
  }
}

/**
 * @param {import("@playwright/test").Locator} locator
 * @param {string} name
 */
async function expectReadableText(locator, name) {
  const contrasts = await textContrast(locator);
  expect(contrasts.length, `${name} must expose readable text.`).toBeGreaterThan(0);
  for (const contrast of contrasts) {
    expect(contrast.ratio, `${name} AA: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
  }
}

/**
 * @param {import("@playwright/test").Locator} locator
 * @param {string} name
 */
async function expectFocusAppearance(locator, name) {
  await expect(locator).toBeVisible();
  await locator.focus();
  await expect(locator).toBeFocused();
  const focus = await focusAppearance(locator);
  expect(focus.visible, `${name} needs a visible focus indicator.`).toBe(true);
  expect(
    focus.contrast,
    `${name} focus indicator must meet WCAG non-text contrast.`,
  ).toBeGreaterThanOrEqual(3);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} name
 */
async function expectDocumentWithinViewport(page, name) {
  const geometry = await page.evaluate(() => ({
    innerWidth: globalThis.innerWidth,
    scrollWidth: globalThis.document.documentElement.scrollWidth,
  }));
  expect(
    geometry.scrollWidth,
    `${name} must not overflow the document horizontally.`,
  ).toBeLessThanOrEqual(geometry.innerWidth);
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
    .locator("h1, h2, p, label, th, td, dt, dd, summary, select, code, span, button")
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

/** @param {unknown} value */
function registrationRows(value) {
  if (!isRecord(value) || !isRecord(value.data) || !Array.isArray(value.data.registrations))
    return null;
  return value.data.registrations;
}

/**
 * @param {unknown} value
 * @returns {{ currentIdentity: { role: string, source: string }, assignments: unknown[] } | null}
 */
function roleState(value) {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !isRecord(value.data.currentIdentity) ||
    typeof value.data.currentIdentity.role !== "string" ||
    typeof value.data.currentIdentity.source !== "string" ||
    !Array.isArray(value.data.assignments)
  ) {
    return null;
  }
  return {
    currentIdentity: {
      role: value.data.currentIdentity.role,
      source: value.data.currentIdentity.source,
    },
    assignments: value.data.assignments,
  };
}

/** @param {unknown} value */
function relayCredentials(value) {
  if (!isRecord(value) || !isRecord(value.data) || !Array.isArray(value.data.credentials))
    return null;
  return value.data.credentials;
}

function readAccessV2Expectation() {
  const value = process.env.WAVE45_EXPECT_ACCESS_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_ACCESS_V2 must be 0 or 1 when supplied.");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
