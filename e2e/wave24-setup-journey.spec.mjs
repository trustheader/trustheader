import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator follows an evidence-derived setup journey for a monitored domain", async ({
  page,
}) => {
  // Existing domain navigation performs five product GETs: list, selected detail, MTA-STS preview,
  // stored initial-policy state, and setup-journey receiving applicability. The tab is a separate
  // stored-read consumer adding exactly one GET (six total), with no mutation request.
  /** @type {string[]} */
  const productRequests = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/domains" ||
      url.pathname.startsWith("/api/v1/domains/") ||
      url.pathname === "/api/v1/mta-sts/preview" ||
      url.pathname === "/api/v1/setup-journey"
    ) {
      productRequests.push(`${url.pathname}${url.search}`);
    }
  });

  await page.goto("/domains");
  const domainsScreen = page.locator('[data-screen="domains"]');
  await expect(
    domainsScreen.getByRole("heading", { name: "Monitored domains", exact: true, level: 1 }),
  ).toBeVisible({ timeout: 30_000 });

  const rows = domainsScreen.locator(
    '[data-v2-list="domains"] [aria-label="Monitored domains table"] tbody tr',
  );
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  const domainLink = rows.first().locator('th[scope="row"] a');
  const domain = (await domainLink.textContent())?.trim() ?? "";
  expect(domain.length).toBeGreaterThan(0);
  const applicabilityResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.pathname === "/api/v1/setup-journey" &&
      url.searchParams.get("policyDomain") === domain
    );
  });
  await domainLink.click();

  const tabs = domainsScreen.getByRole("navigation", { name: "Domain sections", exact: true });
  await expect(tabs).toBeVisible({ timeout: 30_000 });
  // Finish the initial applicability consumer before the tab consumer can exist.
  const applicabilityResponse = await applicabilityResponsePromise;
  expect(applicabilityResponse.status()).toBe(200);
  const applicabilityBody = await applicabilityResponse.json();
  expect(applicabilityBody.status).toBe("ok");
  expect(applicabilityBody.data.policyDomain).toBe(domain);
  const journeyResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.pathname === "/api/v1/setup-journey" &&
      url.searchParams.get("policyDomain") === domain
    );
  });
  await tabs.getByRole("link", { name: "Setup journey", exact: true }).click();
  const journeyResponse = await journeyResponsePromise;
  expect(journeyResponse.status()).toBe(200);
  const journeyBody = await journeyResponse.json();
  expect(journeyBody.status).toBe("ok");
  expect(journeyBody.data.policyDomain).toBe(domain);
  expect(["central", "per-zone"]).toContain(journeyBody.data.ingestMode);
  expect(journeyBody.data.steps).toHaveLength(5);

  const journeyScreen = page.locator('[data-screen="domain-setup-journey"]');
  const populated = journeyScreen.locator('[data-setup-journey="populated"]');
  await expect(populated).toBeVisible({ timeout: 30_000 });
  await expect(populated).toHaveAttribute("data-ingest-mode", journeyBody.data.ingestMode);
  await expect(journeyScreen.locator('[data-wave24-stub="journey"]')).toHaveCount(0);

  const renderedSteps = populated.locator("[data-journey-step]");
  await expect(renderedSteps).toHaveCount(journeyBody.data.steps.length);
  for (const [index, step] of journeyBody.data.steps.entries()) {
    const rendered = renderedSteps.nth(index);
    await expect(rendered).toHaveAttribute("data-journey-step", step.id);
    await expect(rendered).toHaveAttribute("data-step-state", step.state);
    await expect(rendered.getByRole("heading", { name: step.title, exact: true })).toBeVisible();
    await expect(rendered).toContainText(step.detail);
    if (step.state === "complete") {
      expect(step.action).toBeNull();
      await expect(rendered.getByRole("link")).toHaveCount(0);
    } else {
      expect(step.action).not.toBeNull();
      await expect(
        rendered.getByRole("link", { name: step.action.label, exact: true }),
      ).toHaveAttribute("href", step.action.href);
    }
  }

  await expect(
    populated.getByRole("heading", {
      name:
        journeyBody.data.ingestMode === "central"
          ? "Central reporting address"
          : "Direct inbound mail",
      exact: true,
    }),
  ).toBeVisible();

  await expect.poll(() => productRequests.length).toBe(6);
  expect(productRequests).toEqual([
    "/api/v1/domains",
    `/api/v1/domains/${encodeURIComponent(domain)}`,
    `/api/v1/mta-sts/preview?policyDomain=${encodeURIComponent(domain)}`,
    `/api/v1/domains/${encodeURIComponent(domain)}/mta-sts`,
    // Deliberately retain both identical URLs: initial applicability, then the tab's stored read.
    `/api/v1/setup-journey?policyDomain=${encodeURIComponent(domain)}`,
    `/api/v1/setup-journey?policyDomain=${encodeURIComponent(domain)}`,
  ]);
});
