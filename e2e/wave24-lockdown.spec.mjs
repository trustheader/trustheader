import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator follows the non-sending lockdown guide and verifies without DNS publication", async ({
  page,
}) => {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      (request.method() === "GET" && url.pathname === "/api/v1/domains") ||
      (request.method() === "GET" && url.pathname === "/api/v1/lockdown") ||
      (request.method() === "POST" && url.pathname === "/api/v1/lockdown/verify")
    ) {
      requests.push(`${request.method()} ${url.pathname}${url.search}`);
    }
  });

  const domainsResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === "/api/v1/domains",
  );
  await page.goto("/domains");
  /** @type {{ data?: { domains?: Array<{ domain?: string, intentionallyNonSending?: boolean }> } }} */
  const domainsBody = await (await domainsResponse).json();
  const policyDomain = domainsBody?.data?.domains?.find(
    (domain) => domain?.intentionallyNonSending === true,
  )?.domain;
  if (typeof policyDomain !== "string" || policyDomain === "") {
    throw new Error(
      "A monitored domain explicitly marked non-sending is required for lockdown proof.",
    );
  }

  await page.goto(`/domains/${encodeURIComponent(policyDomain)}/lockdown`);
  const screen = page.locator('[data-screen="domain-lockdown"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(
    screen.getByRole("heading", { name: `Lock down ${policyDomain}`, exact: true }),
  ).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);

  // Population before action: a generic route or empty guide cannot satisfy the workflow.
  const records = screen.locator("[data-lockdown-record]");
  await expect(records).toHaveCount(3);
  await expect(records).toContainText(["0 .", "v=spf1 -all", "v=DMARC1; p=reject"]);
  await expect(screen).toContainText("It never publishes or changes DNS");
  await expect(screen.getByRole("button", { name: /^Publish/u })).toHaveCount(0);
  await expect(
    screen.getByRole("heading", { name: "Safe rollback before this domain sends again" }),
  ).toBeVisible();
  await expect(screen).toContainText("disabled by default");

  const verified = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/lockdown/verify",
  );
  await screen.getByRole("button", { name: "Verify lockdown now", exact: true }).click();
  expect((await verified).status()).toBe(200);
  await expect(screen.locator("[data-lockdown-status]")).toBeVisible();
  await expect(screen.locator("[data-lockdown-record-status]")).toHaveCount(3);

  // Exactly three product requests: domain population, guide read, explicit verification. No DNS
  // publication endpoint exists or is called.
  await expect
    .poll(() => requests)
    .toEqual([
      "GET /api/v1/domains",
      `GET /api/v1/lockdown?policyDomain=${encodeURIComponent(policyDomain)}`,
      `POST /api/v1/lockdown/verify?policyDomain=${encodeURIComponent(policyDomain)}`,
    ]);
});
