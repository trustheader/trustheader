import { expect } from "@playwright/test";
import { URL } from "node:url";

import { readHarnessEnvironment } from "./harness-environment.mjs";

/** @param {import('@playwright/test').Page} page */
export async function installAccessHeaders(page) {
  const environment = readHarnessEnvironment();
  const appOrigin = new URL(environment.baseURL).origin;

  await page.route("**/*", async (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== appOrigin) {
      await route.continue();
      return;
    }

    await route.continue({
      headers: { ...request.headers(), ...environment.accessHeaders },
    });
  });
}

/** @param {import('@playwright/test').Page} page */
export async function navigateToAppReadyState(page, path = "/") {
  await installAccessHeaders(page);
  return renderAppReadyState(page, path);
}

/** @param {import('@playwright/test').Page} page */
export async function renderAppReadyState(page, path = "/") {
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });

  await expect(page.locator("#root")).toBeVisible();
  const navigation = page.getByRole("navigation", {
    name: "Primary navigation",
  });
  const navigationTrigger = page.getByRole("button", {
    name: "Open navigation",
  });
  await expect
    .poll(async () => {
      if (await navigationTrigger.isVisible()) return "trigger";
      if (await navigation.isVisible()) return "navigation";
      return "pending";
    })
    .not.toBe("pending");
  await expect(page.locator("main#main-content")).toBeVisible();

  return response;
}
