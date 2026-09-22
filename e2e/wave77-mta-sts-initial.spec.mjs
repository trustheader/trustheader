import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("the domain console validates and safely renders first-time enforce refusal", async ({
  page,
}) => {
  const inventory = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(inventory.ok()).toBe(true);
  const inventoryBody = await inventory.json();
  const domain = inventoryBody?.data?.domains?.find(
    /** @param {{domain?: unknown, isActive?: unknown}} candidate */
    (candidate) => typeof candidate?.domain === "string" && candidate.isActive === true,
  )?.domain;
  if (typeof domain !== "string") throw new Error("An active monitored domain is required.");

  const endpoint = `/api/v1/domains/${encodeURIComponent(domain)}/mta-sts`;
  /** @type {unknown[]} */
  const attemptedMutations = [];
  await page.route("**/api/v1/domains/*/mta-sts", async (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname !== endpoint) return route.fallback();
    if (request.method() === "GET") {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ status: "ok", data: { state: "absent", domain } }),
      });
    }
    if (request.method() !== "PUT") return route.fallback();
    attemptedMutations.push(request.postDataJSON());
    return route.continue({ postData: JSON.stringify({ confirmation: "invalid-for-safe-proof" }) });
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}`, { waitUntil: "domcontentloaded" });
  const firstTimeEnforce = page.getByRole("button", {
    name: "Enforce without a readable incumbent",
    exact: true,
  });
  await expect(firstTimeEnforce).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByText("can make senders fail delivery when MX is wrong", { exact: false }),
  ).toBeVisible();

  await page.locator("#mtasts-incumbentless-enforce-max-age").fill("299");
  await expect(firstTimeEnforce).toBeDisabled();
  await page.locator("#mtasts-incumbentless-enforce-max-age").fill("3600");
  await expect(firstTimeEnforce).toBeEnabled();
  await firstTimeEnforce.click();
  await expect(page.getByText("Confirm enforce without incumbent", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm initial enforcement", exact: true }).click();

  await expect(page.getByRole("alert")).toContainText("Request input is invalid");
  expect(attemptedMutations).toEqual([
    { confirmation: "enforce-without-readable-incumbent", maxAge: 3600 },
  ]);
});
