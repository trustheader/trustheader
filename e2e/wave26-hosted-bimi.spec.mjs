import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("hosted BIMI renders validated asset state and a generated-only record", async ({ page }) => {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  /** @type {{ data?: { domains?: Array<{ domain?: string, isActive?: boolean }> } }} */
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.find((item) => item?.isActive !== false)?.domain;
  if (typeof domain !== "string" || domain.length === 0) {
    throw new Error("An active monitored domain is required for hosted BIMI browser proof.");
  }

  const logoUrl = `https://public.example.invalid/bimi/${domain}/logo.svg`;
  const certificateUrl = `https://public.example.invalid/bimi/${domain}/certificate.pem`;
  const record = `v=BIMI1; l=${logoUrl}; a=${certificateUrl}`;
  await page.route(
    (url) => url.pathname === `/api/v1/domains/${encodeURIComponent(domain)}/hosted-bimi`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          status: "ok",
          data: {
            domain,
            logoUploaded: true,
            certificateUploaded: true,
            ready: true,
            record,
            publishing:
              "The generated record is displayed only; this service does not publish DNS.",
          },
        }),
      });
    },
  );

  await page.goto(`/domains/${encodeURIComponent(domain)}/bimi`);
  const screen = page.locator('[data-screen="domain-bimi"]');
  await expect(screen.getByRole("heading", { name: `Hosted BIMI for ${domain}` })).toBeVisible({
    timeout: 30_000,
  });
  await expect(screen).toContainText("Certificate authority trust is not established");
  await expect(screen.getByText("Validated logo stored.", { exact: true })).toBeVisible();
  await expect(screen.getByText("Validated certificate stored.", { exact: true })).toBeVisible();
  await expect(screen.getByRole("heading", { name: "Generated BIMI DNS record" })).toBeVisible();
  await expect(screen.locator("code")).toHaveText(record);
  await expect(screen).toContainText("does not publish DNS");
  await expect(screen.getByRole("button", { name: /publish/iu })).toHaveCount(0);
});
