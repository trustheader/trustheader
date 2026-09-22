import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

// This fixture-only workflow proves seeded rendering. It is not evidence of a
// populated deployment or of a report's authenticity disposition.
test("the seeded fixture proves forwarded-mail guidance in triage and source drilldown", async ({
  page,
}) => {
  const sourceResponse = await page.request.get("/api/v1/sources/192.0.2.53", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(sourceResponse.ok()).toBe(true);
  expect(await sourceResponse.text()).toContain("SEED-ARC-EVIDENCE");

  await page.goto("/reports?policyDomain=example.invalid");
  const triage = page.locator('[data-forwarded-mail-triage=""]');
  await expect(triage).toBeVisible();
  const article = triage.locator('article[data-forwarded-mail-source="192.0.2.53"]');
  await expect(article).toHaveCount(1);
  const explanation = article.locator('[data-forwarded-mail-explanation=""]');
  await expect(explanation).toContainText("Why SPF fails after forwarding");
  await expect(explanation).toContainText("Benign forwarding is likely");
  const href = await article.getByRole("link").first().getAttribute("href");
  expect(href).toBe("/sources/192.0.2.53");

  await page.goto(href ?? "/not-found");
  const drilldown = page.locator('[data-forwarded-mail-explanation=""]');
  await expect(drilldown).toContainText("How the three cases differ");
});

test("the seeded fixture proves named remediation for a failing supported platform", async ({
  page,
}) => {
  const entitiesResponse = await page.request.get("/api/v1/source-entities", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(entitiesResponse.ok()).toBe(true);
  const entities = await entitiesResponse.json();
  expect(JSON.stringify(entities)).toContain("Microsoft 365");
  expect(JSON.stringify(entities)).toContain("192.0.2.54");

  await page.goto("/sources/192.0.2.54");
  const remediation = page.locator(
    '[data-platform-remediation-key="microsoft-365"]#platform-remediation',
  );
  await expect(remediation).toContainText("Authenticate Microsoft 365");
  await expect(remediation).toContainText("include:spf.protection.outlook.com");
  await expect(remediation).toContainText("DKIM signing");
});

test("the seed proves observed and none-observed SPF mechanism activity without publication", async ({
  page,
}) => {
  const activityResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/spf-activity",
    { timeout: 30_000 },
  );
  await page.goto("/domains/example.invalid/spf-activity");
  const screen = page.locator('[data-screen="domain-spf-activity"]');
  await expect(screen).toBeVisible();
  const response = await activityResponse.catch(() => {
    throw new Error("Seeded SPF activity proof did not receive GET /api/v1/spf-activity.");
  });
  expect(response.ok()).toBe(true);
  /** @type {{ data: { prunePreview: { publishes: boolean } } }} */
  const body = await response.json();
  const serialized = JSON.stringify(body);
  expect(serialized).toContain("include:_spf.used.example.invalid");
  expect(serialized).toContain("include:_spf.unused.example.invalid");
  expect(serialized).toContain("none-observed");
  expect(body.data.prunePreview.publishes).toBe(false);
  await expect(screen.getByText(/absence of evidence, not proof/u)).toBeVisible();
  await expect(screen.getByRole("button", { name: /publish/iu })).toHaveCount(0);
});

test("the seed proves cannot-evaluate readiness with remediation-linked blockers", async ({
  page,
}) => {
  const rolloutResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/rollout",
    { timeout: 30_000 },
  );
  await page.goto("/rollout");
  const screen = page.locator('[data-screen="rollout"]');
  await expect(screen).toBeVisible();
  const response = await rolloutResponse.catch(() => {
    throw new Error("Seeded readiness proof did not receive GET /api/v1/rollout.");
  });
  expect(response.ok()).toBe(true);
  /** @type {{ data: { assessments: Array<{ policyDomain: string, readiness: { state: string }, blockers: Array<{ id: string, remediationHref: string }> }> } }} */
  const body = await response.json();
  const assessment = body.data.assessments.find(
    (candidate) => candidate.policyDomain === "example.invalid",
  );
  expect(assessment).toBeDefined();
  if (assessment === undefined) throw new Error("The seeded rollout assessment is missing.");
  expect(assessment.readiness.state).toBe("cannot-evaluate");
  expect(
    assessment.blockers.some((blocker) => blocker.id.startsWith("source-entity-decision:")),
  ).toBe(true);
  expect(assessment.blockers.every((blocker) => /^\/(?!\/)/u.test(blocker.remediationHref))).toBe(
    true,
  );
  await expect(screen.getByText("Cannot evaluate", { exact: true }).first()).toBeVisible();
});
