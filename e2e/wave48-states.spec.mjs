import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Not-found state retains its visible recovery path in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    await page.goto("/not-found", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="not-found"]');
    await expect(screen).toHaveAttribute("data-v2-states", "not-found");
    await expect(screen.getByRole("heading", { level: 1, name: "Page not found" })).toHaveCount(1);

    const recovery = screen.getByRole("link", { name: "Return to overview", exact: true });
    await expect(recovery).toHaveAttribute("href", "/");
    await recovery.focus();
    await expect(recovery).toBeFocused();
    const focus = await focusAppearance(recovery);
    expect(focus.visible, "Not-found recovery link needs a visible focus indicator.").toBe(true);
    expect(
      focus.contrast,
      "Not-found recovery focus indicator must meet non-text contrast.",
    ).toBeGreaterThanOrEqual(3);

    const contrasts = await textContrast(screen);
    expect(contrasts.length, "Not-found state must expose readable text.").toBeGreaterThan(0);
    for (const contrast of contrasts) {
      expect(
        contrast.ratio,
        `Not-found state AA: ${JSON.stringify(contrast)}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    const geometry = await page.evaluate(() => ({
      innerWidth: globalThis.innerWidth,
      scrollWidth: globalThis.document.documentElement.scrollWidth,
    }));
    expect(
      geometry.scrollWidth,
      "Not-found state must not overflow the document horizontally.",
    ).toBeLessThanOrEqual(geometry.innerWidth);
  });
}
