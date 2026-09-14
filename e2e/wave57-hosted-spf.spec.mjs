import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("hosted SPF renders the API-backed active state and lookup budget", async ({ page }) => {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.find(
    /** @param {{domain?: unknown}} candidate */
    (candidate) => typeof candidate?.domain === "string" && candidate.domain.trim() !== "",
  )?.domain;
  if (typeof domain !== "string") {
    throw new Error("A populated monitored-domain response is required for hosted SPF proof.");
  }

  const targetName = "h-0123456789abcdef01234567._spf.reports.example.invalid";
  const activeValue = "v=spf1 ip4:192.0.2.0/24 ip6:2001:db8::/32 -all";
  const parentValue = `v=spf1 include:sender.example.invalid include:${targetName} ~all`;
  const apiPath = `/api/v1/domains/${encodeURIComponent(domain)}/hosted-spf`;
  /** @type {string[]} */
  const mutations = [];
  let hostedSpfGetCount = 0;

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === apiPath && request.method() === "GET") {
      hostedSpfGetCount += 1;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          apiVersion: "v1",
          status: "ok",
          data: {
            policyDomain: domain,
            targetName,
            status: "active",
            failureCode: null,
            activeRevisionId: "01J00000000000000000000000",
            txtValue: activeValue,
            parentSpfAfter: parentValue,
            lastVerifiedAt: "2026-09-14T12:00:00.000Z",
            sourceCidrs: ["192.0.2.0/24", "2001:db8::/32"],
            sourceCount: 2,
            packedLength: activeValue.length,
            lookupCountBefore: 8,
            lookupCountAfter: 9,
            voidLookupCount: 1,
            pendingAgeSeconds: null,
          },
        }),
      });
      return;
    }
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${url.pathname}`);
    }
    await route.continue();
  });

  const requestObserved = page.waitForRequest(
    (request) =>
      request.method() === "GET" &&
      `${new URL(request.url()).pathname}${new URL(request.url()).search}` === apiPath,
    { timeout: 10_000 },
  );
  await page.goto(`/domains/${encodeURIComponent(domain)}/hosted-spf`, {
    waitUntil: "domcontentloaded",
  });
  await requestObserved;

  const screen = page.locator('[data-screen="domain-hosted-spf"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(screen).toHaveAttribute("data-v2-editor", "hosted-spf");
  await expect(screen).toHaveAttribute("data-hosted-spf-status", "active");
  await expect(screen).toContainText("Hosted SPF is active");
  await expect(screen).toContainText(targetName);
  await expect(screen).toContainText(activeValue);
  await expect(screen.locator('[data-lookup-band="warn"]')).toBeVisible();
  await expect(screen).toHaveAttribute("data-lookup-budget", "9/10");
  await expect(screen).toContainText("9 of 10 SPF lookups used");
  await expect(screen).not.toContainText("Hosted SPF is not configured");
  expect(hostedSpfGetCount).toBe(1);
  expect(mutations, "Hosted SPF presentation proof must not submit a mutation.").toEqual([]);
});
