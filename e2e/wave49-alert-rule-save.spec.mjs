import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`alert rule editor renders a successful save in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    let rule = alertRuleFixture();
    /** @type {string[]} */
    const requests = [];
    let refreshedRule = false;

    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = `${url.pathname}${url.search}`;
      requests.push(`${request.method()} ${path}`);

      if (request.method() === "PATCH" && url.pathname === `/api/v1/alerts/rules/${rule.ruleId}`) {
        const patch = request.postDataJSON();
        rule = {
          ...rule,
          enabled: patch.enabled,
          severity: patch.severity,
          config: {
            ...rule.config,
            delivery: patch.delivery,
            scope: patch.scope,
            channelIds: patch.channelIds,
            threshold: patch.threshold,
            parameters: patch.parameters,
          },
        };
        await fulfill(route, { rule });
        return;
      }

      if (request.method() !== "GET") {
        throw new Error(`Unexpected alert API request: ${request.method()} ${path}`);
      }

      switch (path) {
        case "/api/v1/domains":
          await fulfill(route, {
            domains: [{ policyDomain: "synthetic.invalid" }, { policyDomain: "other.invalid" }],
          });
          return;
        case "/api/v1/alerts/rules":
          refreshedRule ||= rule.config.threshold === 9;
          await fulfill(route, { rules: [rule] });
          return;
        case "/api/v1/alerts/channels":
          await fulfill(route, { channels: [channelFixture()] });
          return;
        case "/api/v1/alerts/history?limit=50":
          await fulfill(route, { events: [] });
          return;
        case "/api/v1/alerts/digests?limit=50":
          await fulfill(route, { digests: [] });
          return;
        case "/api/v1/channel-deliveries?limit=50":
          await fulfill(route, { channels: [], retryScheduleSeconds: [0, 5, 10] });
          return;
        default:
          await route.continue();
      }
    });

    await page.goto("/alerts", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="alerts"]');
    const groups = screen.getByRole("region", { name: "Rules grouped by type" });
    await expect(groups).toBeVisible();
    const edit = groups.getByRole("button", {
      name: "Edit rule: New sender detected for synthetic.invalid",
      exact: true,
    });
    await edit.click();

    const editor = screen.getByRole("dialog", { name: "Edit New sender detected", exact: true });
    await expect(
      editor.getByRole("checkbox", { name: "synthetic.invalid", exact: true }),
    ).toBeChecked();
    await editor.getByRole("checkbox", { name: "other.invalid", exact: true }).check();
    await editor.getByRole("checkbox", { name: "synthetic.invalid", exact: true }).uncheck();
    const threshold = editor.getByRole("spinbutton", { name: "Threshold" });
    await expect(threshold).toHaveValue("3");
    await threshold.fill("9");
    await editor.getByRole("button", { name: "Save rule", exact: true }).click();

    await expect.poll(() => requests.filter((item) => item.startsWith("PATCH ")).length).toBe(1);
    expect(requests.filter((item) => item.startsWith("PATCH "))).toEqual([
      "PATCH /api/v1/alerts/rules/4901",
    ]);
    await expect(screen.getByText("Alert rule updated.", { exact: true })).toBeVisible();
    await expect.poll(() => refreshedRule).toBe(true);
    await expect(editor).toHaveCount(0);
    await groups
      .getByRole("button", {
        name: "Edit rule: New sender detected for other.invalid",
        exact: true,
      })
      .click();
    await expect(threshold).toHaveValue("9");
    await expect(
      editor.getByRole("checkbox", { name: "other.invalid", exact: true }),
    ).toBeChecked();
    expect(rule.config.parameters).toEqual({ consecutiveRuns: 2 });
    await editor.getByRole("button", { name: "Cancel", exact: true }).click();
    await assertContrast(screen);
    test.info().annotations.push({
      type: "renderer-only",
      description: "PATCH was fulfilled locally; this proves rendering, not backend persistence.",
    });
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/**
 * @param {import("@playwright/test").Route} route
 * @param {object} data
 */
async function fulfill(route, data) {
  await route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
  });
}

function alertRuleFixture() {
  return {
    ruleId: 4901,
    ruleType: "new-sender",
    enabled: true,
    severity: "warn",
    config: {
      configVersion: 1,
      delivery: "immediate",
      scope: ["synthetic.invalid"],
      channelIds: ["synthetic-channel"],
      threshold: 3,
      evaluationIntervalSeconds: 3600,
      dedupeWindowSeconds: 3600,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: { consecutiveRuns: 2 },
    },
  };
}

function channelFixture() {
  return {
    channelId: "synthetic-channel",
    kind: "webhook",
    enabled: true,
    targetPreview: "https://alerts.invalid/••••••••",
    createdAt: "2026-09-07T12:00:00.000Z",
    lastAttemptAt: null,
    lastOutcome: null,
  };
}

/** @param {import("@playwright/test").Locator} locator */
async function assertContrast(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, `${sample.tag} must meet AA.`).toBeGreaterThanOrEqual(4.5);
}
