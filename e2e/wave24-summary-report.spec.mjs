import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator can reach and identify the downloadable formatted stakeholder summary", async ({
  page,
}) => {
  /** @type {string[]} */
  const requests = [];
  const schedule = {
    scheduleId: "summary-proof",
    tenantId: "browser-proof",
    scope: { kind: "all-domains" },
    cadence: { unit: "month", interval: 1, atUtc: "07:00", dayOfMonth: 1 },
    anchorAt: "2026-08-01T07:00:00.000Z",
    enabled: true,
    lastCompletedPeriodEnd: "2026-08-24T07:00:00.000Z",
    emailChannelId: null,
  };
  await page.route("**/api/v1/scheduled-exports**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET") return route.fallback();
    requests.push(`${url.pathname}${url.search}`);
    const detail = url.pathname === "/api/v1/scheduled-exports/summary-proof";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        apiVersion: "v1",
        status: "ok",
        data: detail
          ? {
              schedule,
              runs: [],
              artifacts: [
                {
                  artifactId: "stakeholder-html",
                  scheduleId: schedule.scheduleId,
                  periodKey: "proof-period",
                  kind: "stakeholder",
                  filename: "scheduled-summary-2026-08-24.html",
                  contentType: "text/html; charset=utf-8",
                  byteLength: 4096,
                  createdAt: "2026-08-24T07:01:00.000Z",
                },
              ],
              nextCursor: null,
            }
          : { schedules: [schedule], nextCursor: null },
      }),
    });
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Scheduled exports", exact: true }).click();
  await expect(page).toHaveURL(/\/scheduled-exports$/u);

  const screen = page.locator('[data-screen="scheduled-exports"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByText(
      "Durable technical reports, formatted HTML stakeholder summaries, CSV, and JSON for one domain or all monitored domains.",
      { exact: true },
    ),
  ).toBeVisible();

  // Population first prevents an empty downloads panel from satisfying the format assertion.
  const rows = screen.locator('[data-artifact-row=""]');
  await expect.poll(() => rows.count()).toBe(1);
  const summary = rows.first();
  await expect(summary.getByText("Formatted HTML", { exact: true })).toBeVisible();
  const download = summary.getByRole("link", {
    name: /Download scheduled-summary-2026-08-24\.html, Formatted HTML/u,
  });
  await expect(download).toHaveAttribute("download", "scheduled-summary-2026-08-24.html");
  await expect(download).toHaveAttribute(
    "href",
    "/api/v1/scheduled-exports/summary-proof/artifacts/stakeholder-html",
  );

  // This read-only workflow adds exactly two API requests: collection then selected detail.
  expect(requests).toEqual([
    "/api/v1/scheduled-exports",
    "/api/v1/scheduled-exports/summary-proof",
  ]);
});
