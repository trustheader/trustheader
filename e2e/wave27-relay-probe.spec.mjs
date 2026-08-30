import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("relay exposes scoped credential state without rendering a credential value", async ({
  page,
}) => {
  await page.route(
    (url) => url.pathname === "/api/v1/relay",
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          status: "ok",
          data: {
            credentials: [
              {
                credentialId: "credential-id",
                fromDomain: "sender.example.invalid",
                envelopeAllowlist: ["operator@example.invalid"],
                rateLimitPerMinute: 5,
                state: "active",
                issuedAt: "2026-01-01T00:00:00.000Z",
                revokedAt: null,
              },
            ],
          },
        }),
      });
    },
  );

  await page.goto("/relay");
  const screen = page.locator('[data-screen="relay"]');
  await expect(screen.getByRole("heading", { name: "Secure relay" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(screen).toContainText("exact envelope recipient allowlist");
  await expect(screen).toContainText("Never retry an uncertain submission");
  await expect(screen).toContainText("sender.example.invalid");
  await expect(screen.getByRole("button", { name: "Revoke" })).toBeVisible();
  await expect(screen).not.toContainText("relay.");
});

test("probe renders verdict explanations while source content remains absent", async ({ page }) => {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.find(isActiveDomain)?.domain;
  if (typeof domain !== "string" || domain.length === 0) {
    throw new Error("An active monitored domain is required for probe browser proof.");
  }
  await page.route(
    (url) => url.pathname === `/api/v1/domains/${encodeURIComponent(domain)}/probe`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          status: "ok",
          data: {
            address: {
              issuedAt: "2026-01-01T00:00:00.000Z",
              expiresAt: "2026-01-08T00:00:00.000Z",
              revokedAt: null,
            },
            results: [
              {
                receivedAt: "2026-01-01T00:00:01.000Z",
                verdicts: [{ method: "spf", result: "pass" }],
                explanations: ["SPF passed according to the receiving infrastructure."],
              },
            ],
          },
        }),
      });
    },
  );

  await page.goto(`/domains/${encodeURIComponent(domain)}/probe`);
  const screen = page.locator('[data-screen="domain-probe"]');
  await expect(
    screen.getByRole("heading", { name: `Authentication probe for ${domain}` }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(screen).toContainText(
    "never enters report analytics, source intelligence, or the raw archive",
  );
  await expect(screen).toContainText("SPF passed according to the receiving infrastructure.");
  await expect(screen).not.toContainText("body that must not be archived");
});

/** @param {any} item */
function isActiveDomain(item) {
  return item?.isActive !== false;
}
