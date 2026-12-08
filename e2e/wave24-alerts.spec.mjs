import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator keeps provisioned rules visible when digest history cannot load", async ({
  page,
}) => {
  /** @type {string[]} */
  const alertRequests = [];
  /** @type {Array<{ path: string, status: number }>} */
  const alertResponses = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/api/v1/alerts/")) {
      alertRequests.push(`${url.pathname}${url.search}`);
    }
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname.startsWith("/api/v1/alerts/")) {
      alertResponses.push({
        path: `${url.pathname}${url.search}`,
        status: response.status(),
      });
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Alerts & notifications", exact: true }).click();
  await expect(page).toHaveURL(/\/alerts$/u);

  const screen = page.locator('[data-screen="alerts"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", {
      name: "Alerts & notifications",
      exact: true,
    }),
  ).toBeVisible();

  // The four initial requests are rules, channels, history and digests: this workflow adds four.
  await expect.poll(() => alertRequests.length).toBe(4);
  expect([...alertRequests].sort()).toEqual([
    "/api/v1/alerts/channels",
    "/api/v1/alerts/digests?limit=50",
    "/api/v1/alerts/history?limit=50",
    "/api/v1/alerts/rules",
  ]);
  expect(alertResponses.find((response) => response.path === "/api/v1/alerts/rules")?.status).toBe(
    200,
  );

  // Population first: old clients receive a successful rules response but replace it with an empty
  // model when the digest request fails, so this fails before any empty-state assertion can pass.
  const ruleCards = screen
    .getByRole("region", { name: "Rules grouped by type" })
    .locator("li[data-rule-type]");
  await expect.poll(() => ruleCards.count()).toBeGreaterThan(0);
  await expect(screen.getByRole("tabpanel", { name: "Rules", exact: true })).toBeVisible();
  await expect(screen.getByText("The shipped rule catalogue could not be loaded.")).toHaveCount(0);
});

test("an operator sees pipeline delivery history without a fabricated active state", async ({
  page,
}) => {
  /** @type {number[]} */
  const diagnosticsResponses = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/diagnostics") {
      diagnosticsResponses.push(response.status());
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Diagnostics", exact: true }).click();
  await expect(page).toHaveURL(/\/diagnostics$/u);

  const screen = page.locator('[data-screen="diagnostics"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", {
      name: "Recent pipeline alert deliveries",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    screen.getByText("This is delivery history, not an active or resolved alert state.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect.poll(() => diagnosticsResponses).toEqual([200]);

  // Old clients label this screen as an active-state surface. The new surface remains truthful both
  // when deliveries exist and when the bounded history is empty.
  await expect(
    screen.getByText("Pipeline alert state is unavailable", { exact: true }),
  ).toHaveCount(0);
  await expect(screen.getByText("No pipeline alerts are active", { exact: true })).toHaveCount(0);
});
