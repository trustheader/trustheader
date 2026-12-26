import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`roles renders a selected assignment and save result in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const assignment = {
      identityKey: "service@example.invalid",
      role: "viewer",
      updatedAt: "2026-09-01T12:00:00.000Z",
      updatedBy: "admin@example.invalid",
    };
    const mutations = await installApiFixtures(
      page,
      {
        "/api/v1/roles": {
          authorizationBootstrapOpen: false,
          configuredAdmins: ["admin@example.invalid"],
          assignments: [assignment],
          currentIdentity: {
            identityKey: "admin@example.invalid",
            role: "admin",
          },
        },
      },
      {
        onMutation: (request) => {
          if (request.method() === "PUT") assignment.role = "operator";
          return { assignment };
        },
      },
    );

    await page.goto("/roles", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="roles"]');
    await expect(screen.getByRole("table", { name: "Persisted identity roles" })).toBeVisible();
    await screen.getByRole("button", { name: "Edit role for service@example.invalid" }).click();
    await expect(screen.getByRole("form", { name: "Edit role assignment" })).toBeVisible();
    await expect(screen.getByRole("combobox", { name: "Role" })).toHaveValue("viewer");

    await screen.getByRole("combobox", { name: "Role" }).selectOption("operator");
    await screen.getByRole("button", { name: "Save role" }).click();
    await expect.poll(() => mutations.filter((item) => item.startsWith("PUT ")).length).toBe(1);
    await expect(
      screen.locator('[data-status="info"]').getByText("Operator", { exact: true }),
    ).toBeVisible();
    await assertContrast(screen);
    test.info().annotations.push({
      type: "renderer-only",
      description: "PUT was intercepted and only the renderer request path was exercised.",
    });
  });
}

for (const theme of themes) {
  test(`alerts preserves independent empty and detail-error regions in ${theme}`, async ({
    page,
  }) => {
    await configureAppearance(page, theme);
    const mutations = await installApiFixtures(page, {
      "/api/v1/alerts/rules": { rules: [] },
      "/api/v1/alerts/channels": { channels: [] },
      "/api/v1/alerts/history?limit=50": { events: [] },
      "/api/v1/alerts/digests?limit=50": { digests: [] },
      "/api/v1/channel-deliveries?limit=50": { __httpStatus: 503, error: "Unavailable" },
    });

    await page.goto("/alerts", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="alerts"]');
    await expect(screen.locator('[data-v2-list="alerts"]')).toBeVisible();
    await expect(
      screen.getByRole("heading", { name: "No alert rules are available" }),
    ).toBeVisible();
    await screen.getByRole("tab", { name: "Delivery channels" }).click();
    await expect(
      screen.getByRole("heading", { name: "No delivery channels configured" }),
    ).toBeVisible();
    await expect(
      screen.getByRole("heading", { name: "Webhook delivery log could not load" }),
    ).toBeVisible();
    await screen.getByRole("tab", { name: "Alert history" }).click();
    await expect(screen.getByRole("heading", { name: "Nothing has fired yet" })).toBeVisible();
    expect(mutations, "State rendering must not call an alert mutation.").toEqual([]);
  });
}

for (const theme of themes) {
  test(`scheduled exports renders empty detail and action status in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const schedule = scheduleFixture();
    const mutations = await installApiFixtures(
      page,
      {
        "/api/v1/scheduled-exports": {
          schedules: [schedule],
          nextCursor: null,
        },
        "/api/v1/scheduled-exports/schedule-1": {
          schedule,
          runs: [],
          artifacts: [],
          nextCursor: null,
        },
      },
      {
        onMutation: (request) => {
          if (request.method() === "PATCH") schedule.enabled = false;
          return { schedule };
        },
      },
    );

    await page.goto("/scheduled-exports", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="scheduled-exports"]');
    await expect(screen).toHaveAttribute("data-v2-list", "scheduled-exports");
    await expect(screen.getByText("No completed artifacts are available yet.")).toBeVisible();
    await editorlessPause(screen, mutations);

    const editor = screen.locator('[data-v2-editor="scheduled-export"]');
    const trigger = editor.getByRole("button", { name: "Remove schedule" });
    await trigger.click();
    const dialog = screen.getByRole("alertdialog", { name: "Remove scheduled export?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-describedby", "remove-schedule-consequence");
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(mutations, "Only the earlier intercepted pause may mutate.").toEqual([
      "PATCH /api/v1/scheduled-exports/schedule-1",
    ]);
    await assertContrast(screen);
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {Record<string, any>} fixtures
 * @param {{ onMutation?: (request: import("@playwright/test").Request) => object }} [options]
 */
async function installApiFixtures(page, fixtures, { onMutation = () => ({}) } = {}) {
  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
      const data = onMutation(request);
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ status: "ok", data }),
      });
      return;
    }
    const url = new URL(request.url());
    const key = `${url.pathname}${url.search}`;
    const fixture = fixtures[key] ?? fixtures[url.pathname];
    if (fixture === undefined) {
      await route.continue();
      return;
    }
    if (fixture.__httpStatus !== undefined) {
      await route.fulfill({
        status: fixture.__httpStatus,
        contentType: "application/json",
        body: JSON.stringify({ status: "error", error: { message: fixture.error } }),
      });
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ apiVersion: "v1", status: "ok", data: fixture }),
    });
  });
  return mutations;
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/** @param {import("@playwright/test").Locator} locator */
async function assertContrast(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
}

/** @param {import("@playwright/test").Locator} screen @param {string[]} mutations */
async function editorlessPause(screen, mutations) {
  const editor = screen.locator('[data-v2-editor="scheduled-export"]');
  await editor.getByRole("button", { name: "Pause schedule" }).click();
  await expect.poll(() => mutations.filter((item) => item.startsWith("PATCH ")).length).toBe(1);
  await expect(screen.getByRole("status").filter({ hasText: "Schedule paused." })).toBeVisible();
  await expect(editor.getByRole("button", { name: "Resume schedule" })).toBeVisible();
}

function scheduleFixture() {
  return {
    scheduleId: "schedule-1",
    tenantId: "tenant-a",
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: "07:00" },
    anchorAt: "2026-09-02T07:00:00.000Z",
    enabled: true,
    emailChannelId: null,
  };
}
