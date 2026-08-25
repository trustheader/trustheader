import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("bootstrap-open is visible and the admin-only roles page is reachable", async ({ page }) => {
  const apiRequests = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/v1/diagnostics" || pathname === "/api/v1/roles") {
      apiRequests.push(`${request.method()} ${pathname}`);
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Diagnostics", exact: true }).click();
  await expect(page).toHaveURL(/\/diagnostics$/u);
  await expect(
    page.getByRole("alert", { name: "Authorization bootstrap warning", exact: true }),
  ).toContainText("Every verified Access identity currently has administrator access");
  await expect(
    page.getByRole("alert", { name: "Authorization bootstrap warning", exact: true }),
  ).toContainText("Configure the administrator identity list before relying on role restrictions");

  await page.getByRole("link", { name: "Access and roles", exact: true }).click();
  await expect(page).toHaveURL(/\/roles$/u);
  const screen = page.getByRole("region", { name: "Access and roles", exact: true });
  await expect(
    screen.getByRole("heading", { name: "Access and roles", exact: true }),
  ).toBeVisible();
  await expect(
    screen.getByRole("alert", { name: "Authorization bootstrap warning", exact: true }),
  ).toContainText("every valid Access identity is temporarily an admin");
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
  await expect.poll(() => apiRequests).toEqual(["GET /api/v1/diagnostics", "GET /api/v1/roles"]);
});
