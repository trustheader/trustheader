import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

for (const theme of ["light", "dark"]) {
  test(`export confirmation is a bounded dismissible status toast in ${theme}`, async ({
    page,
  }) => {
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
    /** @type {string[]} */
    const mutations = [];
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      if (request.method() !== "GET") {
        mutations.push(request.method());
        await route.abort();
      } else if (new URL(request.url()).pathname === "/api/v1/export") {
        await route.fulfill({ contentType: "application/json", body: "[]" });
      } else {
        await route.continue();
      }
    });
    await page.goto("/data-export", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="bulk-export"]');
    await screen.getByLabel("Format").selectOption("json");
    const button = screen.getByRole("button", { name: "Download export", exact: true });
    const download = page.waitForEvent("download");
    await button.click();
    expect((await download).suggestedFilename()).toBe("reports.json");
    const toast = page.locator('[data-sonner-toast][data-removed="false"]');
    await expect(toast).toHaveCount(1);
    await expect(toast.getByRole("status")).toHaveText("reports.json download started.");
    const samples = await textContrast(toast);
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples) expect(sample.ratio).toBeGreaterThanOrEqual(4.5);
    await toast.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(toast).toHaveCount(0);

    // Repeated confirmations update the same toast, not an unbounded stack.
    for (let count = 0; count < 3; count += 1) {
      const started = page.waitForEvent("download");
      await button.click();
      await started;
    }
    await expect(toast).toHaveCount(1);
    await page.mouse.move(0, 0);
    await expect(toast).toHaveCount(0, { timeout: 6000 });
    // Automatic expiry releases the identity too, even during the exit animation.
    const restarted = page.waitForEvent("download");
    await button.click();
    await restarted;
    await expect(toast).toHaveCount(1);
    await toast.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(toast).toHaveCount(0);
    expect(mutations).toEqual([]);
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "Intercepted export body proves download initiation and notification, not backend export or saved-file persistence.",
    });
  });
}
