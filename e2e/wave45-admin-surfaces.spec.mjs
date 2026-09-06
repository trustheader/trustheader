import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectV2 = process.env.WAVE45_EXPECT_ADMIN_V2 !== "0";
/** @type {readonly (readonly ["light" | "dark", number, number])[]} */
const appearances = [
  ["light", 1440, 900],
  ["dark", 1440, 900],
  ["light", 390, 844],
  ["dark", 390, 844],
];
test.use({ extraHTTPHeaders: accessHeaders });

for (const [theme, width, height] of appearances)
  for (const route of ["/incidents", "/data-export", "/pending-changes"]) {
    test(`${route} ${theme} ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
      /** @type {number[]} */
      const statuses = [];
      page.on("response", (r) => {
        if (r.request().method() === "GET" && new URL(r.url()).pathname.startsWith("/api/v1/"))
          statuses.push(r.status());
      });
      await page.goto(route, { waitUntil: "domcontentloaded" });
      const screen = page.locator(`[data-screen="${screenName(route)}"]`);
      await expect(screen).toBeVisible({ timeout: 30000 });
      await expect(page.locator(`[data-v2-list="${screenName(route)}"]`)).toHaveCount(
        expectV2 ? 1 : 0,
      );
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const state = await routeState(screen, route);
      if (route === "/data-export") {
        await page.waitForTimeout(500);
        expect(statuses).toHaveLength(0);
      } else {
        await expect.poll(() => statuses.length).toBeGreaterThan(0);
        expect(statuses.every((x) => x === 200)).toBe(true);
      }
      expect(state.hasOverflow).toBe(false);
      expect(state.contrast.length).toBeGreaterThan(0);
      for (const sample of state.contrast)
        expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
      const control = screen.locator("button,a,input,select,textarea").first();
      if (await control.count()) {
        await control.focus();
        await expect(control).toBeFocused();
        const focus = await focusAppearance(control);
        expect(focus.visible).toBe(true);
        expect(focus.contrast).toBeGreaterThanOrEqual(3);
      }
    });
  }

/** @param {import("@playwright/test").Locator} screen @param {string} route */
async function routeState(screen, route) {
  const selector =
    route === "/incidents"
      ? "[data-incident-row]"
      : route === "/pending-changes"
        ? "[data-pending-change]"
        : "form";
  const collection = screen.locator(selector);
  const empty = screen.getByText(
    route === "/incidents"
      ? "No spoof incidents have been populated"
      : route === "/pending-changes"
        ? "No pending changes"
        : "Prepare an export",
    { exact: false },
  );
  await expect(collection.first().or(empty).first()).toBeVisible();
  const kind = (await collection.count()) ? "populated" : "empty";
  if (kind === "empty") await expect(empty).toBeVisible();
  return {
    kind,
    hasOverflow: await screen.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    contrast: await textContrast(screen),
  };
}
/** @param {string} route */
function screenName(route) {
  return route === "/data-export" ? "bulk-export" : route.slice(1);
}
