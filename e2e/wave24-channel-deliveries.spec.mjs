import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees bounded webhook attempt chains and mask-only custom headers", async ({
  page,
}) => {
  /** @type {string[]} */
  const relevantRequests = [];
  /** @type {{ status: number, body: { data?: { channels?: Array<{ kind: string, headers: Array<{ maskedValue: string, name: string }> }>, retryScheduleSeconds?: number[] } } } | undefined} */
  let deliveryResponse;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      request.method() === "GET" &&
      (url.pathname.startsWith("/api/v1/alerts/") || url.pathname === "/api/v1/channel-deliveries")
    ) {
      relevantRequests.push(`${url.pathname}${url.search}`);
    }
  });
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/channel-deliveries") {
      deliveryResponse = { status: response.status(), body: await response.json() };
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Alerts & notifications", exact: true }).click();
  await expect(page).toHaveURL(/\/alerts$/u);
  const screen = page.locator('[data-screen="alerts"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });

  await screen.getByRole("tab", { name: "Delivery channels", exact: true }).click();
  await expect(
    screen.getByRole("heading", { name: "Webhook delivery log", exact: true }),
  ).toBeVisible();
  await expect(
    screen.getByText("Immediate, then after 5s and 10s; three attempts maximum.", {
      exact: false,
    }),
  ).toBeVisible();

  // Four existing alert reads plus this lane's one delivery-log read.
  await expect.poll(() => relevantRequests.length).toBe(5);
  expect([...relevantRequests].sort()).toEqual([
    "/api/v1/alerts/channels",
    "/api/v1/alerts/digests?limit=50",
    "/api/v1/alerts/history?limit=50",
    "/api/v1/alerts/rules",
    "/api/v1/channel-deliveries?limit=50",
  ]);
  await expect.poll(() => deliveryResponse?.status).toBe(200);

  const channels = deliveryResponse?.body?.data?.channels;
  expect(Array.isArray(channels)).toBe(true);
  if (!Array.isArray(channels)) throw new Error("The channel delivery response is malformed.");
  expect(deliveryResponse?.body?.data?.retryScheduleSeconds).toEqual([0, 5, 10]);
  for (const channel of channels) {
    expect(channel.kind).toBe("webhook");
    expect(Array.isArray(channel.headers)).toBe(true);
    for (const header of channel.headers) {
      expect(Object.keys(header).sort()).toEqual(["maskedValue", "name"]);
      expect(header.maskedValue).toBe("••••••••");
    }
  }
});
