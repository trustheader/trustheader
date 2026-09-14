import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reaches older filtered audit activity without mixing pages", async ({ page }) => {
  /** @type {string[]} */
  const requests = [];
  /** @param {number} id */
  const auditEvent = (id) => ({
    id,
    actor: "browser-proof",
    method: "PATCH",
    routePath: "/api/v1/domains/:domain",
    pathParams: { domain: "example.invalid" },
    outcome: 200,
    at: "2026-09-14T12:00:00.000Z",
  });
  await page.route("**/api/v1/audit**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.fallback();
    const url = new URL(request.url());
    requests.push(url.search);
    const cursor = url.searchParams.get("cursor");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        apiVersion: "v1",
        status: "ok",
        data:
          cursor === null
            ? {
                events: Array.from({ length: 50 }, (_, index) => auditEvent(100 - index)),
                nextCursor: 51,
              }
            : { events: [auditEvent(50)], nextCursor: null },
      }),
    });
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Audit log", exact: true }).click();
  const screen = page.getByRole("region", { name: "Audit log", exact: true });
  await screen.getByLabel("Actor identity key", { exact: true }).fill("browser-proof");
  await screen.getByRole("button", { name: "Apply filters", exact: true }).click();
  await expect(screen.locator("tbody tr")).toHaveCount(50);
  await screen.getByRole("button", { name: "Load older events", exact: true }).click();
  await expect(screen.locator("tbody tr")).toHaveCount(51);

  expect(requests.at(-1)).toBe("?actor=browser-proof&limit=50&cursor=51");
  await expect(screen.getByText("browser-proof", { exact: true })).toHaveCount(51);
});
