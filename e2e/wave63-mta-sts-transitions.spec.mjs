import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("the domain console promotes and reverts a captured MTA-STS revision", async ({ page }) => {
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
  const testing = policyState(domain, "testing", "0123456789abcdef", 1);
  const enforce = policyState(domain, "enforce", "abcdef0123456789", 2);
  /** @type {unknown[]} */
  const mutations = [];
  await page.route("**/api/v1/domains/*/mta-sts", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname !== endpoint) return route.fallback();
    if (request.method() === "GET") {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(ok(testing)) });
    }
    if (request.method() !== "PUT") return route.fallback();
    const body = request.postDataJSON();
    mutations.push(body);
    if (body?.confirmation === "promote-to-enforce") {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(ok({ ...pending(enforce), promoted: true })),
      });
    }
    if (
      body?.confirmation === "confirm-testing-policy" &&
      body.expectedPolicyId === enforce.policy.id
    ) {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(ok({ ...enforce, confirmed: true })),
      });
    }
    if (body?.confirmation === "revert-to-testing") {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(ok({ ...pending(testing, 3), reverted: true })),
      });
    }
    if (
      body?.confirmation === "confirm-testing-policy" &&
      body.expectedPolicyId === testing.policy.id
    ) {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(
          ok({ ...testing, policy: { ...testing.policy, revision: 3 }, confirmed: true }),
        ),
      });
    }
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ status: "error" }),
    });
  });

  await page.goto(`/domains/${encodeURIComponent(domain)}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Promote to enforce", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByText("Promote to enforce", { exact: true }).click();
  await page.getByRole("button", { name: "Confirm promotion", exact: true }).click();
  await expect(page.getByText("Confirm DNS discovery", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm DNS discovery", exact: true }).click();
  await page.getByRole("button", { name: "Confirm discovery", exact: true }).click();
  await expect(page.getByText("Revert to testing", { exact: true })).toBeVisible();
  await page.getByText("Revert to testing", { exact: true }).click();
  await page.getByRole("button", { name: "Confirm rollback", exact: true }).click();
  await expect(page.getByText("Confirm DNS discovery", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm DNS discovery", exact: true }).click();
  await page.getByRole("button", { name: "Confirm discovery", exact: true }).click();
  await expect(page.getByText("Promote to enforce", { exact: true })).toBeVisible();
  expect(mutations).toEqual([
    {
      confirmation: "promote-to-enforce",
      expectedPolicyId: "0123456789abcdef",
      expectedRevision: 1,
    },
    {
      confirmation: "confirm-testing-policy",
      expectedPolicyId: "abcdef0123456789",
      expectedRevision: 2,
    },
    {
      confirmation: "revert-to-testing",
      expectedPolicyId: "abcdef0123456789",
      expectedRevision: 2,
    },
    {
      confirmation: "confirm-testing-policy",
      expectedPolicyId: "0123456789abcdef",
      expectedRevision: 3,
    },
  ]);
});

/** @param {string} domain @param {"testing" | "enforce"} mode @param {string} id @param {number} revision */
function policyState(domain, mode, id, revision) {
  const body = `version: STSv1\r\nmode: ${mode}\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n`;
  return {
    state: "prepared",
    domain,
    discovery: "published",
    policy: {
      id,
      mode,
      mx: ["mx.example.invalid"],
      maxAge: 86400,
      body,
      createdAt: "2026-09-14T12:00:00.000Z",
      publishedAt: "2026-09-14T12:30:00.000Z",
      revision,
    },
  };
}

/** @param {ReturnType<typeof policyState>} state @param {number | undefined} revision */
function pending(state, revision = undefined) {
  return {
    ...state,
    discovery: "pending",
    policy: {
      ...state.policy,
      ...(revision === undefined ? {} : { revision }),
      publishedAt: null,
    },
  };
}

/** @param {unknown} data */
function ok(data) {
  return { status: "ok", data };
}
