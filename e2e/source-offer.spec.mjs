import { expect } from "@playwright/test";

import { test } from "./release-smoke-fixture.mjs";

test("running application visibly offers its AGPL source", async ({ smokePage: page }) => {
  const response = await page.goto("/source", {
    waitUntil: "domcontentloaded",
  });

  expect(response).not.toBeNull();
  expect(response?.status()).toBe(200);

  const notice = page.locator("body");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("GNU Affero General Public License, version 3");
  await expect(notice).toContainText(
    "The complete corresponding source for the version running here is available from the operator of this instance.",
  );
});
