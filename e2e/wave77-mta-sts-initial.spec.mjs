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
  // First-time enforcement requires a receiving domain, independent of live inventory.
  await page.route("**/api/v1/setup-journey?*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.searchParams.get("policyDomain") !== domain)
      return route.fallback();
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "ok",
        data: {
          policyDomain: domain,
          ingestMode: "central",
          mtaStsApplicability: "applicable",
          observedMessageCount: null,
          steps: [],
        },
      }),
    });
  });
  await page.route("**/api/v1/mta-sts/preview?*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.searchParams.get("policyDomain") !== domain)
      return route.fallback();
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "ok",
        data: {
          preview: {
            status: "preview",
            requiresPublicationConfirmation: true,
            domain,
            mode: "testing",
            mx: ["mx.example.invalid"],
            dnsRecord: "v=STSv1; id=receivingfixture",
            body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 1209600\r\n",
          },
        },
      }),
    });
  });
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
