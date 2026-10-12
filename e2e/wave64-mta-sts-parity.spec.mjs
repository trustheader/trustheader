import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("the domain console submits both captured-revision parity confirmations", async ({ page }) => {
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
  // Applicability must match the receiving MX in the prepared policy, not live inventory.
  await page.route("**/api/v1/setup-journey?*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.searchParams.get("policyDomain") !== domain)
      return route.fallback();
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        ok({
          policyDomain: domain,
          ingestMode: "central",
          mtaStsApplicability: "applicable",
          observedMessageCount: null,
          steps: [],
        }),
      ),
    });
  });
  const testing = policyState(domain, "testing", "0123456789abcdef", 1, 86400, "pending");
  const enforce = policyState(domain, "enforce", "abcdef0123456789", 2, 1209600, "pending");
  const publishedEnforce = policyState(
    domain,
    "enforce",
    "abcdef0123456789",
    2,
    1209600,
    "published",
  );
  const updatedEnforce = policyState(domain, "enforce", "fedcba9876543210", 3, 43200, "pending");
  let current = testing;
  /** @type {unknown[]} */
  const mutations = [];
  await page.route("**/api/v1/domains/*/mta-sts", async (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname !== endpoint) return route.fallback();
    if (request.method() === "GET") {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(ok(current)) });
    }
    if (request.method() !== "PUT") return route.fallback();
    const body = request.postDataJSON();
    mutations.push(body);
    if (body?.confirmation === "enforce-before-first-publication") {
      current = publishedEnforce;
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(ok({ ...enforce, enforced: true })),
      });
    }
    if (body?.confirmation === "set-enforce-max-age") {
      current = updatedEnforce;
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(ok({ ...updatedEnforce, changed: true })),
      });
    }
    return route.fulfill({ status: 400, contentType: "application/json", body: "{}" });
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Enforce before first publication", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.locator("#mtasts-prepublication-max-age").fill("1209600");
  await page.getByText("Enforce before first publication", { exact: true }).click();
  await page.getByRole("button", { name: "Confirm enforcement", exact: true }).click();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("Set enforce max_age", { exact: true })).toBeVisible();
  await page.locator("#mtasts-enforce-max-age").fill("43200");
  await page.getByText("Set enforce max_age", { exact: true }).click();
  await page.getByRole("button", { name: "Confirm max_age change", exact: true }).click();

  expect(mutations).toEqual([
    {
      confirmation: "enforce-before-first-publication",
      expectedPolicyId: "0123456789abcdef",
      expectedRevision: 1,
      maxAge: 1209600,
    },
    {
      confirmation: "set-enforce-max-age",
      expectedPolicyId: "abcdef0123456789",
      expectedRevision: 2,
      maxAge: 43200,
    },
  ]);
});

/** @param {string} domain @param {"testing" | "enforce"} mode @param {string} id @param {number} revision @param {number} maxAge @param {"pending" | "published"} discovery */
function policyState(domain, mode, id, revision, maxAge, discovery) {
  return {
    state: "prepared",
    domain,
    discovery,
    policy: {
      id,
      mode,
      mx: ["mx.example.invalid"],
      maxAge,
      body: `version: STSv1\r\nmode: ${mode}\r\nmx: mx.example.invalid\r\nmax_age: ${maxAge}\r\n`,
      createdAt: "2026-09-14T12:00:00.000Z",
      publishedAt: discovery === "published" ? "2026-09-14T12:30:00.000Z" : null,
      revision,
    },
  };
}

/** @param {unknown} data */
function ok(data) {
  return { status: "ok", data };
}
