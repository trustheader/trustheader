import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`alert channels and webhook delivery detail render local outcomes in ${theme}`, async ({
    page,
  }) => {
    await configureAppearance(page, theme);
    const fixtures = alertFixtures();
    const mutations = await installAlertFixtures(page, fixtures);

    await page.goto("/alerts", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="alerts"]');
    await screen.getByRole("tab", { name: "Delivery channels", exact: true }).click();

    await expect(
      screen.getByRole("heading", { name: "Webhook delivery log", exact: true }),
    ).toBeVisible();
    await expect(
      screen.getByRole("list", { name: "synthetic-webhook masked custom headers", exact: true }),
    ).toContainText("••••••••");
    await expect(
      screen.getByRole("table", {
        name: "synthetic-webhook webhook attempt chains",
        exact: true,
      }),
    ).toContainText("event:4901:channel:synthetic-webhook");

    const addChannel = screen.getByRole("form", { name: "Add a delivery channel", exact: true });
    const name = addChannel.getByLabel("Delivery channel name", { exact: true });
    const target = addChannel.getByLabel("Target", { exact: true });
    const submit = addChannel.getByRole("button", { name: "Add delivery channel", exact: true });
    await name.fill("Synthetic Webhook");
    await submit.click();
    await expect(name).toHaveAccessibleDescription(
      "That delivery channel ID is already in use. Choose a different name.",
    );
    await expect(target).toHaveAccessibleDescription(
      "Enter a valid HTTPS endpoint on a public hostname.",
    );
    expect(mutations).toEqual([]);
    await name.fill("Added Webhook");
    await expect(addChannel.getByLabel("Delivery channel ID", { exact: true })).toHaveValue(
      "added-webhook",
    );
    await target.fill("https://example.com/synthetic");
    await submit.click();
    await expect(screen.getByText("Delivery channel added.", { exact: true })).toBeVisible();

    const added = channelCard(screen, "added-webhook");
    await expect(added).toBeVisible();
    await added.getByRole("button", { name: "Test", exact: true }).click();
    const testDialog = page.getByRole("alertdialog", { name: "Send a test notification?" });
    const cancel = testDialog.getByRole("button", { name: "Cancel", exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    expect(mutations).toEqual(["POST /api/v1/alerts/channels"]);
    await added.getByRole("button", { name: "Test", exact: true }).click();
    await testDialog.getByRole("button", { name: "Send test", exact: true }).click();
    await expect(added.getByRole("status")).toContainText("Test notification delivered");
    await expect(added).toContainText("delivered");

    await added.getByRole("button", { name: "Remove", exact: true }).click();
    await page
      .getByRole("alertdialog", { name: "Remove delivery channel?" })
      .getByRole("button", { name: "Remove delivery channel", exact: true })
      .click();
    await expect(
      screen.getByText("Delivery channel removed and detached from rules.", { exact: true }),
    ).toBeVisible();
    await expect(screen.getByRole("heading", { name: "added-webhook", exact: true })).toHaveCount(
      0,
    );
    expect(mutations).toEqual([
      "POST /api/v1/alerts/channels",
      "POST /api/v1/alerts/channels/added-webhook/test",
      "DELETE /api/v1/alerts/channels/added-webhook",
    ]);
    await assertContrast(screen);
    rendererOnlyAnnotation();
  });

  test(`alert history and digests render populated delivery detail in ${theme}`, async ({
    page,
  }) => {
    await configureAppearance(page, theme);
    const fixtures = alertFixtures();
    const mutations = await installAlertFixtures(page, fixtures);

    await page.goto("/alerts", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="alerts"]');
    await screen.getByRole("tab", { name: "Alert history", exact: true }).click();

    await expect(
      screen.getByRole("table", { name: "Alert events and their delivery state", exact: true }),
    ).toContainText("Synthetic alert detail.");
    await expect(
      screen.getByRole("table", { name: "Alert events and their delivery state", exact: true }),
    ).toContainText("attempt 3 — permanent-failure");
    await expect(
      screen.getByRole("table", {
        name: "Daily digest deliveries by delivery channel",
        exact: true,
      }),
    ).toContainText("synthetic-webhook");
    await expect(screen.getByText("Events: 4901", { exact: true })).toBeVisible();
    expect(mutations, "Rendering populated alert detail must not mutate channels.").toEqual([]);
    await assertContrast(screen);
    rendererOnlyAnnotation();
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {ReturnType<typeof alertFixtures>} fixtures
 */
async function installAlertFixtures(page, fixtures) {
  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = `${url.pathname}${url.search}`;

    if (request.method() === "GET") {
      switch (path) {
        case "/api/v1/alerts/rules":
          await fulfill(route, { rules: fixtures.rules });
          return;
        case "/api/v1/alerts/channels":
          await fulfill(route, { channels: fixtures.channels });
          return;
        case "/api/v1/alerts/history?limit=50":
          await fulfill(route, { events: fixtures.events });
          return;
        case "/api/v1/alerts/digests?limit=50":
          await fulfill(route, { digests: fixtures.digests });
          return;
        case "/api/v1/channel-deliveries?limit=50":
          await fulfill(route, fixtures.channelDeliveries);
          return;
        default:
          throw new Error(`Unexpected alert API request: GET ${path}`);
      }
    }

    mutations.push(`${request.method()} ${url.pathname}`);
    if (request.method() === "POST" && url.pathname === "/api/v1/alerts/channels") {
      const { channelId, kind } = request.postDataJSON();
      const channel = {
        channelId,
        kind,
        enabled: true,
        targetPreview: "https://alerts.invalid/••••••••",
        createdAt: "2026-09-07T12:00:00.000Z",
        lastAttemptAt: /** @type {string | null} */ (null),
        lastOutcome: /** @type {"delivered" | "retryable-failure" | "permanent-failure" | null} */ (
          null
        ),
      };
      fixtures.channels.push(channel);
      await fulfill(route, { channel }, 201);
      return;
    }
    if (
      request.method() === "POST" &&
      url.pathname === "/api/v1/alerts/channels/added-webhook/test"
    ) {
      const channel = fixtures.channels.find((item) => item.channelId === "added-webhook");
      if (channel === undefined)
        throw new Error("The synthetic channel was not added before testing.");
      channel.lastAttemptAt = "2026-09-07T12:01:00.000Z";
      channel.lastOutcome = "delivered";
      await fulfill(route, {
        attempt: {
          ...deliveryAttempt("delivered"),
          channelId: channel.channelId,
          eventId: null,
          attemptNumber: 1,
        },
      });
      return;
    }
    if (request.method() === "DELETE" && url.pathname === "/api/v1/alerts/channels/added-webhook") {
      const index = fixtures.channels.findIndex((item) => item.channelId === "added-webhook");
      if (index === -1) throw new Error("The synthetic channel was not available for removal.");
      const [channel] = fixtures.channels.splice(index, 1);
      await fulfill(route, { channel, detachedFromRules: [] });
      return;
    }
    throw new Error(`Unexpected alert mutation: ${request.method()} ${path}`);
  });
  return mutations;
}

/**
 * @param {import("@playwright/test").Route} route
 * @param {object} data
 * @param {number} [status]
 */
async function fulfill(route, data, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
  });
}

/** @param {import("@playwright/test").Locator} screen @param {string} channelId */
function channelCard(screen, channelId) {
  return screen
    .getByRole("heading", { name: channelId, exact: true })
    .locator("xpath=ancestor::section[1]");
}

function alertFixtures() {
  return {
    rules: [],
    channels: [
      {
        channelId: "synthetic-webhook",
        kind: "webhook",
        enabled: true,
        targetPreview: "https://alerts.invalid/••••••••",
        createdAt: "2026-09-07T12:00:00.000Z",
        lastAttemptAt: /** @type {string | null} */ (null),
        lastOutcome: /** @type {"delivered" | "retryable-failure" | "permanent-failure" | null} */ (
          null
        ),
      },
    ],
    events: [
      {
        eventId: 4901,
        ruleId: 4901,
        ruleType: "new-sender",
        eventKey: "synthetic-event",
        policyDomain: "synthetic.invalid",
        eventType: "new-sender-detected",
        severity: "warn",
        detail: "Synthetic alert detail.",
        createdAt: "2026-09-07T12:00:00.000Z",
        deliveryState: "failed",
        attempts: [deliveryAttempt()],
      },
    ],
    digests: [
      {
        digestId: "synthetic-digest",
        channelId: "synthetic-webhook",
        periodStart: "2026-09-06T00:00:00.000Z",
        periodEnd: "2026-09-07T00:00:00.000Z",
        eventIds: [4901],
        state: "failed",
        attempts: [
          {
            ...deliveryAttempt(),
            attemptId: "synthetic-digest-attempt",
            eventId: null,
            digestId: "synthetic-digest",
          },
        ],
      },
    ],
    channelDeliveries: {
      retryScheduleSeconds: [0, 5, 10],
      channels: [
        {
          channelId: "synthetic-webhook",
          kind: "webhook",
          headers: [{ name: "authorization", maskedValue: "••••••••" }],
          deliveries: [
            {
              idempotencyKey: "event:4901:channel:synthetic-webhook",
              state: "exhausted",
              attempts: [deliveryAttempt()],
            },
          ],
        },
      ],
    },
  };
}

/** @param {"delivered" | "permanent-failure"} [outcome] */
function deliveryAttempt(outcome = "permanent-failure") {
  return {
    attemptId: "synthetic-attempt",
    eventId: 4901,
    digestId: null,
    channelId: "synthetic-webhook",
    attemptNumber: 3,
    at: "2026-09-07T12:01:00.000Z",
    outcome,
    statusCode: outcome === "delivered" ? 200 : 410,
    detail:
      outcome === "delivered" ? "Synthetic delivery succeeded." : "Synthetic terminal response.",
  };
}

/** @param {import("@playwright/test").Locator} locator */
async function assertContrast(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
}

function rendererOnlyAnnotation() {
  test.info().annotations.push({
    type: "renderer-only",
    description: "Alert API mutations were fulfilled locally; backend persistence is not proven.",
  });
}
