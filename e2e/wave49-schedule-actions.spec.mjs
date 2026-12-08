import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`scheduled export actions render their outcomes in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const { mutations } = await installFixtures(page);

    await page.goto("/scheduled-exports", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="scheduled-exports"]');
    await expect(screen).toHaveAttribute("data-v2-list", "scheduled-exports");
    await expect(screen.getByRole("button", { name: "Resume schedule" })).toBeVisible();

    await screen.getByRole("button", { name: "Resume schedule" }).click();
    await expect(screen.getByRole("status").filter({ hasText: "Schedule resumed." })).toBeVisible();
    expect(mutations).toContain("PATCH /api/v1/scheduled-exports/schedule-1");

    const editor = screen.locator('[data-v2-editor="scheduled-export"]');
    const time = editor.getByLabel("UTC time", { exact: true });
    await time.fill("12:30");
    await editor.getByRole("button", { name: "Update UTC time" }).click();
    await expect(
      screen.getByRole("status").filter({ hasText: "Schedule time updated." }),
    ).toBeVisible();
    await expect(time).toHaveValue("12:30");
    expect(mutations.filter((item) => item.startsWith("PATCH "))).toHaveLength(2);

    await screen.getByRole("button", { name: "Create schedule" }).click();
    await screen.getByRole("combobox", { name: "Domain scope" }).selectOption("all-domains");
    await screen.getByRole("spinbutton", { name: "Every" }).fill("1");
    await screen.getByLabel("UTC time", { exact: true }).last().fill("09:00");
    // Match the form's default weekly cadence on Mondays.
    await screen.getByLabel("First reporting date").fill("2026-09-07");
    await screen.getByRole("button", { name: "Create schedule", exact: true }).click();
    await expect(
      screen.getByRole("status").filter({ hasText: "Scheduled export created." }),
    ).toBeVisible();
    expect(mutations).toContain("POST /api/v1/scheduled-exports");

    const remove = editor.getByRole("button", { name: "Remove schedule" });
    await remove.click();
    const dialog = screen.getByRole("alertdialog", { name: "Remove scheduled export?" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Remove schedule", exact: true }).click();
    await expect(
      screen.getByRole("status").filter({ hasText: "Scheduled export removed." }),
    ).toBeVisible();
    await expect(screen.locator("[data-schedule-row]")).toHaveCount(1);
    expect(mutations).toContain("DELETE /api/v1/scheduled-exports/schedule-1");

    const contrast = await textContrast(screen);
    expect(contrast.length, "Scheduled export action states need measurable text.").toBeGreaterThan(
      0,
    );
    for (const sample of contrast) {
      expect(sample.ratio, `${sample.tag} must meet AA.`).toBeGreaterThanOrEqual(4.5);
    }
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "All scheduled-export mutations were intercepted; no backend persistence was proven.",
    });
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/** @param {import("@playwright/test").Page} page */
async function installFixtures(page) {
  /** @type {string[]} */
  const mutations = [];
  let schedules = [scheduleFixture(false)];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${url.pathname}`);
      let data = {};
      if (request.method() === "PATCH" && url.pathname.endsWith("/schedule-1")) {
        const body = JSON.parse(request.postData() ?? "{}");
        schedules = schedules.map((item) => ({
          ...item,
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(body.cadence === undefined ? {} : { cadence: body.cadence, anchorAt: body.anchorAt }),
        }));
      }
      if (request.method() === "POST" && url.pathname === "/api/v1/scheduled-exports") {
        const schedule = { ...scheduleFixture(true, "schedule-2"), ...request.postDataJSON() };
        schedules = [...schedules, schedule];
        data = { schedule };
      }
      if (request.method() === "DELETE" && url.pathname.endsWith("/schedule-1")) {
        schedules = schedules.filter((item) => item.scheduleId !== "schedule-1");
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
      });
      return;
    }
    if (url.pathname === "/api/v1/scheduled-exports") {
      await fulfill(route, { schedules, nextCursor: null });
      return;
    }
    if (url.pathname === "/api/v1/scheduled-exports/schedule-1") {
      const schedule = schedules.find((item) => item.scheduleId === "schedule-1");
      if (schedule === undefined) {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({
            apiVersion: "v1",
            status: "error",
            error: { code: "not-found", message: "Schedule not found." },
          }),
        });
        return;
      }
      await fulfill(route, {
        schedule,
        runs: [],
        artifacts: [],
        nextCursor: null,
      });
      return;
    }
    await route.continue();
  });
  return { mutations };
}

/** @param {import("@playwright/test").Route} route @param {object} data */
async function fulfill(route, data) {
  await route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
  });
}

/** @param {boolean} enabled @param {string} [scheduleId] */
function scheduleFixture(enabled, scheduleId = "schedule-1") {
  return {
    scheduleId,
    tenantId: "tenant-a",
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: enabled ? "09:00" : "07:00" },
    anchorAt: "2026-09-02T07:00:00.000Z",
    enabled,
    emailChannelId: null,
  };
}
