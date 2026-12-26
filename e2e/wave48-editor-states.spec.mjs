import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`Alert rule editor opens without saving in ${theme}`, async ({ page }) => {
    const mutations = await prepareReadOnlyAppearance(page, theme);
    await page.goto("/alerts", { waitUntil: "domcontentloaded" });

    const screen = page.locator('[data-screen="alerts"]');
    await expect(screen.locator('[data-v2-list="alerts"]')).toBeVisible();
    const ruleTriggers = screen
      .getByRole("region", { name: "Rules grouped by type" })
      .getByRole("button", { name: /^Edit /u });
    await expect(
      ruleTriggers,
      "A populated alert rule is required to prove the Rule Editor journey.",
    ).not.toHaveCount(0);

    await ruleTriggers.first().click();
    const editor = screen.getByRole("dialog", { name: /^Edit /u });
    await expect(editor).toBeInViewport();
    await expect(editor.getByRole("button", { name: "Save rule", exact: true })).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(ruleTriggers.first()).toBeFocused();
    expect(mutations, "Opening and closing an alert editor must not save a rule.").toEqual([]);
  });

  test(`Scheduled export editor opens and cancels removal in ${theme}`, async ({ page }) => {
    const mutations = await prepareReadOnlyAppearance(page, theme);
    await page.goto("/scheduled-exports", { waitUntil: "domcontentloaded" });

    const screen = page.locator('[data-screen="scheduled-exports"]');
    await expect(screen).toHaveAttribute("data-v2-list", "scheduled-exports");
    const scheduleTriggers = screen.locator("[data-schedule-row] th button");
    await expect(
      scheduleTriggers,
      "A populated scheduled export is required to prove the removal-cancel journey.",
    ).not.toHaveCount(0);

    await scheduleTriggers.first().click();
    const editor = screen.locator('[data-v2-editor="scheduled-export"]');
    await expect(editor).toBeVisible();
    await expect(
      editor.getByRole("form", { name: "Schedule UTC time", exact: true }),
    ).toBeVisible();

    const remove = editor.getByRole("button", { name: "Remove schedule", exact: true });
    await remove.click();
    const dialog = page.getByRole("alertdialog", { name: "Remove scheduled export?", exact: true });
    await expect(dialog).toBeVisible();
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(dialog).toHaveCount(0);
    await expect(remove).toBeFocused();
    expect(mutations, "Cancelling schedule removal must not delete or modify a schedule.").toEqual(
      [],
    );
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {"light" | "dark"} theme
 */
async function prepareReadOnlyAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((preference) => {
    localStorage.setItem("trustheader-theme", preference);
  }, theme);

  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    if (route.request().method() === "GET") {
      await route.continue();
      return;
    }
    mutations.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    await route.abort();
  });
  return mutations;
}
