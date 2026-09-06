import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("authorization is closed: no bootstrap warning, configured admins, admin identity", async ({
  page,
}) => {
  /** @type {string[]} */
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
  // The page must be really rendered before asserting an absence.
  await expect(page.getByRole("heading", { name: "Diagnostics", exact: true })).toBeVisible();
  await expect(
    page.getByRole("alert", { name: "Authorization bootstrap warning", exact: true }),
  ).toHaveCount(0);

  await page.getByRole("link", { name: "Access and roles", exact: true }).click();
  await expect(page).toHaveURL(/\/roles$/u);
  const screen = page.getByRole("region", { name: "Access and roles", exact: true });
  await expect(
    screen.getByRole("heading", { name: "Access and roles", exact: true }),
  ).toBeVisible();
  await expect(
    screen.getByRole("alert", { name: "Authorization bootstrap warning", exact: true }),
  ).toHaveCount(0);

  // The authenticated service-token identity resolves to admin through the
  // configured list, and the configured list is non-empty. Identity values are
  // deliberately not asserted or recorded.
  const currentIdentity = screen.getByRole("region", { name: "Current identity", exact: true });
  await expect(currentIdentity).toContainText("admin");
  await expect(
    screen.getByRole("heading", { name: "Configured administrator identities", exact: true }),
  ).toBeVisible();
  await expect(screen.getByText("No identities are configured through the secret.")).toHaveCount(0);

  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
  await expect.poll(() => apiRequests).toEqual(["GET /api/v1/diagnostics", "GET /api/v1/roles"]);
});
