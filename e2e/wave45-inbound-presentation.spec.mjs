import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedInboundV2 = readInboundV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Inbound correspondent dashboard reports its actual disabled or empty state in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    const requests = observeInboundRequests(page);
    await configureAppearance(page, theme, viewport);
    const responsePromise = page.waitForResponse(isInboundGet("/api/v1/inbound/correspondents"));
    const navigation = await page.goto("/inbound", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);

    const response = await responsePromise;
    await expectOnlyGetRequests(requests);
    const screen = page.locator('[data-screen="inbound-correspondents"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(
      screen.getByRole("heading", { name: "Correspondents", exact: true }),
    ).toBeVisible();
    await expectInboundMarker(screen, "inbound");

    const body = await response.json().catch(() => null);
    const data = inboundCorrespondents(body);
    const ready = response.status() === 200 && data !== null;
    const focusState = ready
      ? data.correspondents.length === 0
        ? "empty"
        : "content"
      : "unavailable";
    if (ready) {
      await expect(screen.getByText("Loading inbound correspondents", { exact: true })).toHaveCount(
        0,
      );
      if (data.correspondents.length === 0) {
        await expect(
          screen.getByRole("heading", { name: "No retained correspondence", exact: true }),
        ).toBeVisible();
        await expect(
          screen.getByText("This does not show that no mail was received.", { exact: false }),
        ).toBeVisible();
        await expect(screen.locator("[data-inbound-summary] dd")).toHaveText(["0", "0", "0", "0"]);
      } else {
        const inventory = expectedInboundV2
          ? screen.getByRole("region", {
              name: "Inbound correspondent inventory",
              exact: true,
            })
          : screen.getByRole("list", { name: "Inbound correspondent inventory", exact: true });
        const rows = expectedInboundV2
          ? inventory.locator("tbody tr")
          : inventory.getByRole("listitem");
        await expect(rows.first()).toBeVisible();
        expect(await rows.count()).toBe(data.correspondents.length);
      }
    } else {
      expect(
        response.status(),
        "The unavailable inbound dashboard must be an HTTP failure.",
      ).toBeGreaterThanOrEqual(400);
      await expect(
        screen.getByRole("heading", {
          name: "Inbound correspondents are unavailable",
          exact: true,
        }),
      ).toBeVisible();
      await expect(screen.locator("[data-inbound-summary]")).toHaveCount(0);
    }

    await expectReadableText(screen, "Inbound correspondent dashboard");
    await expectFocusableControl(screen, "Inbound correspondent dashboard", focusState);
    await expectDocumentWithinViewport(page, "Inbound correspondent dashboard");
  });

  test(`Inbound setup preserves its actual disabled configuration in ${theme} at ${viewportName} width without enabling it`, async ({
    page,
  }) => {
    const requests = observeInboundRequests(page);
    await configureAppearance(page, theme, viewport);
    const responsePromise = page.waitForResponse(isInboundGet("/api/v1/inbound/setup"));
    const navigation = await page.goto("/inbound/setup", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);

    const response = await responsePromise;
    await expectOnlyGetRequests(requests);
    const screen = page.locator('[data-screen="inbound-setup"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(
      screen.getByRole("heading", { name: "Set up inbound copy analysis", exact: true }),
    ).toBeVisible();
    await expectInboundMarker(screen, "inbound-setup");

    const body = await response.json().catch(() => null);
    const setup = inboundSetup(body);
    const ready = response.status() === 200 && setup !== null;
    const focusState = ready ? "content" : "unavailable";
    if (ready) {
      await expect(screen.getByText("Loading inbound setup", { exact: true })).toHaveCount(0);
      if (setup.enabled === false) {
        const editor = screen.getByRole("region", { name: "Enable inbound analysis", exact: true });
        await expect(
          editor.getByRole("heading", { name: "Choose a provider setup path", exact: true }),
        ).toBeVisible();
        await expect(editor.getByRole("combobox", { name: "Provider", exact: true })).toBeVisible();
        await expect(
          editor.getByRole("button", { name: "Enable inbound analysis", exact: true }),
        ).toBeVisible();
        await expect(screen.locator("[data-inbound-address]")).toHaveCount(0);
      } else {
        await expect(
          screen.getByRole("region", { name: "Inbound routing address", exact: true }),
        ).toBeVisible();
        await expect(
          screen.getByRole("region", { name: "Inbound receipt verification", exact: true }),
        ).toBeVisible();
      }
    } else {
      expect(
        response.status(),
        "The unavailable inbound setup must be an HTTP failure.",
      ).toBeGreaterThanOrEqual(400);
      await expect(
        screen.getByRole("heading", { name: "Inbound setup could not load", exact: true }),
      ).toBeVisible();
    }

    await expectReadableText(screen, "Inbound setup");
    await expectFocusableControl(screen, "Inbound setup", focusState);
    await expectDocumentWithinViewport(page, "Inbound setup");
  });

  test(`Inbound signals reports its actual empty or unavailable state in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    const requests = observeInboundRequests(page);
    await configureAppearance(page, theme, viewport);
    const responsePromise = page.waitForResponse(isInboundGet("/api/v1/inbound/signals"));
    const navigation = await page.goto("/inbound/signals", { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);

    const response = await responsePromise;
    await expectOnlyGetRequests(requests);
    const screen = page.locator('[data-screen="inbound-signals"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(screen.getByRole("heading", { name: "Signals", exact: true })).toBeVisible();
    await expectInboundMarker(screen, "inbound-signals");

    const body = await response.json().catch(() => null);
    const signals = inboundSignals(body);
    const ready = response.status() === 200 && signals !== null;
    const focusState = ready ? (signals.length === 0 ? "empty" : "content") : "unavailable";
    if (ready) {
      await expect(screen.getByText("Loading inbound signals", { exact: true })).toHaveCount(0);
      if (signals.length === 0) {
        await expect(
          screen.getByRole("heading", { name: "No inbound signals", exact: true }),
        ).toBeVisible();
        await expect(
          screen.getByText("No signal has been derived from retained evidence.", { exact: true }),
        ).toBeVisible();
      } else {
        const inventory = expectedInboundV2
          ? screen.getByRole("region", { name: "Inbound signals", exact: true })
          : screen.getByRole("list", { name: "Inbound signals", exact: true });
        const rows = expectedInboundV2
          ? inventory.locator("tbody tr")
          : inventory.getByRole("listitem");
        await expect(rows.first()).toBeVisible();
        expect(await rows.count()).toBe(signals.length);
      }
    } else {
      expect(
        response.status(),
        "The unavailable inbound signals view must be an HTTP failure.",
      ).toBeGreaterThanOrEqual(400);
      await expect(
        screen.getByRole("heading", { name: "Inbound signals are unavailable", exact: true }),
      ).toBeVisible();
    }

    await expectReadableText(screen, "Inbound signals");
    await expectFocusableControl(screen, "Inbound signals", focusState);
    await expectDocumentWithinViewport(page, "Inbound signals");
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
 * @param {string} pathname
 * @returns {(response: import("@playwright/test").Response) => boolean}
 */
function isInboundGet(pathname) {
  return (response) =>
    response.request().method() === "GET" && new URL(response.url()).pathname === pathname;
}

/** @param {import("@playwright/test").Page} page */
function observeInboundRequests(page) {
  /** @type {{ method: string, pathname: string }[]} */
  const requests = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/api/v1/inbound"))
      requests.push({ method: request.method(), pathname });
  });
  return requests;
}

/** @param {{ method: string, pathname: string }[]} requests */
async function expectOnlyGetRequests(requests) {
  expect(requests.length, "The route must observe at least one inbound API read.").toBeGreaterThan(
    0,
  );
  expect(
    requests.every((request) => request.method === "GET"),
    `Inbound proof must not mutate setup or evidence: ${JSON.stringify(requests)}`,
  ).toBe(true);
}

/**
 * @param {import("@playwright/test").Locator} screen
 * @param {"inbound" | "inbound-setup" | "inbound-signals"} name
 */
async function expectInboundMarker(screen, name) {
  const marker = screen.page().locator(`[data-v2-list="${name}"]`);
  if (expectedInboundV2) {
    await expect(marker).toHaveCount(1);
    await expect(marker).toHaveAttribute("data-v2-list", name);
  } else {
    await expect(marker).toHaveCount(0);
  }
}

/**
 * @param {import("@playwright/test").Locator} screen
 * @param {string} name
 */
async function expectReadableText(screen, name) {
  const contrasts = await textContrast(screen);
  expect.soft(contrasts.length, `${name} must expose readable text.`).toBeGreaterThan(0);
  const uniqueContrasts = new Map(
    contrasts.map((contrast) => [
      [
        contrast.tag,
        contrast.classes,
        contrast.foreground,
        contrast.background,
        contrast.ratio,
      ].join("\\u0000"),
      contrast,
    ]),
  );
  for (const contrast of uniqueContrasts.values()) {
    expect
      .soft(contrast.ratio, `${name} AA: ${JSON.stringify(contrast)}`)
      .toBeGreaterThanOrEqual(4.5);
  }
}

/**
 * @param {import("@playwright/test").Locator} screen
 * @param {string} name
 * @param {"content" | "empty" | "unavailable"} state
 */
async function expectFocusableControl(screen, name, state) {
  const controls = screen.locator(
    'a[href]:visible, button:not([disabled]):visible, input:not([disabled]):visible, select:not([disabled]):visible, [role="region"][tabindex="0"]:visible',
  );
  const count = await controls.count();
  // Static enabled setup and signal rows can legitimately have no interactive control.
  test.info().annotations.push({
    type: "focusable-control-count",
    description: `${name}: ${count} (${state})`,
  });
  if (count === 0) return;
  const target = controls.first();
  await expect.soft(target).toBeVisible();
  await target.focus();
  await expect.soft(target).toBeFocused();
  const focus = await focusAppearance(target);
  expect.soft(focus.visible, `${name} needs a visible focus indicator.`).toBe(true);
  expect
    .soft(focus.contrast, `${name} focus indicator must meet WCAG non-text contrast.`)
    .toBeGreaterThanOrEqual(3);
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

/**
 * @param {unknown} value
 * @returns {{ correspondents: unknown[] } | null}
 */
function inboundCorrespondents(value) {
  if (!isRecord(value) || !isRecord(value.data) || !Array.isArray(value.data.correspondents)) {
    return null;
  }
  return { correspondents: value.data.correspondents };
}

/**
 * @param {unknown} value
 * @returns {{ enabled: boolean } | null}
 */
function inboundSetup(value) {
  if (!isRecord(value) || !isRecord(value.data) || typeof value.data.enabled !== "boolean") {
    return null;
  }
  return { enabled: value.data.enabled };
}

/**
 * @param {unknown} value
 * @returns {unknown[] | null}
 */
function inboundSignals(value) {
  return isRecord(value) && isRecord(value.data) && Array.isArray(value.data.signals)
    ? value.data.signals
    : null;
}

function readInboundV2Expectation() {
  const value = process.env.WAVE45_EXPECT_INBOUND_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_INBOUND_V2 must be 0 or 1 when supplied.");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
