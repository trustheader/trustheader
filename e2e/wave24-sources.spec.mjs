import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reviews named source entities instead of ASN groups", async ({ page }) => {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/source-entities") {
      requests.push(url.pathname);
    }
  });

  await page.goto("/sources");
  const screen = page.locator('[data-screen="sources"][data-source-model="named-entities"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(screen.getByRole("heading", { name: "Sending sources" })).toBeVisible();
  await expect(screen).not.toContainText("Sources by network");

  // The named inventory adds exactly one request. Address evidence loads only after drilldown.
  await expect.poll(() => requests).toEqual(["/api/v1/source-entities"]);
});
