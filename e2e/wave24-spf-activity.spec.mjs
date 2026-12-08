import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator previews SPF activity without publishing a DNS change", async ({ page }) => {
  /** @type {string[]} */
  const authenticatedRequests = ["GET /api/v1/domains"];
  /** @type {unknown} */
  let activityBody = null;
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const policyDomain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof policyDomain !== "string" || policyDomain === "") {
    throw new Error("The live tenant has no monitored domain for SPF activity proof.");
  }

  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) {
      authenticatedRequests.push(`${request.method()} ${url.pathname}`);
    }
  });
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/api/v1/spf-activity" && response.ok()) {
      activityBody = await response.json();
    }
  });

  await page.goto(`/domains/${encodeURIComponent(policyDomain)}/spf-activity`);
  const screen = page.locator('[data-screen="domain-spf-activity"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `SPF activity for ${policyDomain}` }),
  ).toBeVisible();
  await expect(screen.getByText(/absence of evidence, not proof/u)).toBeVisible();
  await expect(
    screen.getByText("Preview only: nothing is published.", { exact: false }),
  ).toBeVisible();
  await expect(screen.getByRole("button", { name: /publish/iu })).toHaveCount(0);

  await expect.poll(() => activityBody).not.toBeNull();
  expect(prunePublishes(activityBody)).toBe(false);
  expect(authenticatedRequests.toSorted()).toEqual(
    [
      "GET /api/v1/assessments",
      "GET /api/v1/domains",
      `GET /api/v1/domains/${encodeURIComponent(policyDomain)}`,
      "GET /api/v1/spf-activity",
    ].toSorted(),
  );
});

/** @param {unknown} value */
function prunePublishes(value) {
  if (value === null || typeof value !== "object") return null;
  const data = Reflect.get(value, "data");
  if (data === null || typeof data !== "object") return null;
  const preview = Reflect.get(data, "prunePreview");
  if (preview === null || typeof preview !== "object") return null;
  const publishes = Reflect.get(preview, "publishes");
  return typeof publishes === "boolean" ? publishes : null;
}
