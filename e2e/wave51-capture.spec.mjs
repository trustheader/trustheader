import process from "node:process";
import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

// Failure diagnostics must not retain the live setup page's address values.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";

test.use({ extraHTTPHeaders: accessHeaders });

test("an authorized operator can inspect the capture panel without opening a window", async ({
  page,
}) => {
  const statusResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/inbound/capture-window" &&
      response.request().method() === "GET",
  );

  await page.goto("/inbound/setup", { waitUntil: "domcontentloaded" });
  const screen = page.locator('[data-screen="inbound-setup"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  const response = await statusResponse;
  expect(response.status()).toBe(200);
  await expect(
    page.getByRole("region", { name: "Inbound structure capture", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("button", { name: "Open capture window", exact: true })
      .or(page.locator('[data-inbound-capture-window="active"]')),
  ).toBeVisible();
});
