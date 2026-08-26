import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const ROLLOUT_RESPONSE_TIMEOUT_MS = 60_000;

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees evidence-derived per-domain readiness with linked blockers", async ({
  page,
}) => {
  test.setTimeout(75_000);
  /** @type {string[]} */
  const apiRequests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
    }
  });
  const rolloutResponse = page.waitForResponse(
    (response) => {
      const url = new URL(response.url());
      return response.request().method() === "GET" && url.pathname === "/api/v1/rollout";
    },
    { timeout: ROLLOUT_RESPONSE_TIMEOUT_MS },
  );

  await page.goto("/not-found");
  await page.getByRole("link", { name: "Rollout & enforcement", exact: true }).click();
  await expect(page).toHaveURL(/\/rollout$/u);
  await expect(page.locator('[data-screen="rollout"]')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => apiRequests).toEqual(["GET /api/v1/rollout"]);
  const response = await rolloutResponse.catch(() => {
    throw new Error(
      "Rollout readiness proof did not receive its bounded GET /api/v1/rollout response within 60 seconds.",
    );
  });
  expect(response.ok(), "Rollout readiness response was not successful.").toBe(true);
  const rolloutPayload = await response.json();

  const assessments = rolloutPayload?.data?.assessments;
  expect(Array.isArray(assessments)).toBe(true);
  expect(assessments.length).toBeGreaterThan(0);
  const allowedStates = new Set(["ready", "not-ready", "cannot-evaluate", "maintain-and-verify"]);
  for (const assessment of assessments) {
    expect(allowedStates.has(assessment.readiness.state)).toBe(true);
    expect(Number.isSafeInteger(assessment.readiness.blockingSourceCount)).toBe(true);
    expect(assessment.readiness).not.toHaveProperty("score");
    for (const blocker of assessment.blockers) {
      expect(blocker.remediationHref).toMatch(/^\/(?!\/)/u);
    }
    if (assessment.currentStage.kind === "reject") {
      expect(assessment.readiness.state).toBe("maintain-and-verify");
    }
  }

  const summaries = page.getByRole("group", { name: "Domain rollout summaries" });
  await expect(summaries.getByRole("heading", { level: 2 })).toHaveCount(assessments.length);
  await expect(
    summaries
      .locator(".status-pill > span:last-child")
      .filter({ hasText: /^(Ready|Not ready|Cannot evaluate|Maintain and verify)/u }),
  ).toHaveCount(assessments.length);
});
