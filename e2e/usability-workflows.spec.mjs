import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

// Mirrors the deployed queue contract in wrangler.jsonc. A dead-letter row cannot exist until the
// initial delivery has exhausted all five 30-second retries. The additional allowance covers Queue
// scheduling, the dead-letter consumer, and the next five-second observation without weakening the
// requirement that both exact rows appear.
const SYNTHETIC_TRIAGE_QUEUE_MAX_RETRIES = 5;
const SYNTHETIC_TRIAGE_QUEUE_RETRY_DELAY_MS = 30_000;
// Run 33268859872 proved that 90 seconds of scheduling allowance was insufficient: the processing
// failure was visible, but the DLQ consumer had not recorded its paired row after 240 seconds.
const SYNTHETIC_TRIAGE_QUEUE_SETTLEMENT_ALLOWANCE_MS = 270_000;
const SYNTHETIC_TRIAGE_PAIR_OBSERVATION_MS =
  SYNTHETIC_TRIAGE_QUEUE_MAX_RETRIES * SYNTHETIC_TRIAGE_QUEUE_RETRY_DELAY_MS +
  SYNTHETIC_TRIAGE_QUEUE_SETTLEMENT_ALLOWANCE_MS;
const SYNTHETIC_TRIAGE_BASELINE_SETTLEMENT_MS = 120_000;
const SYNTHETIC_TRIAGE_WORKFLOW_OVERHEAD_MS = 90_000;
const FAILURE_REPORT_ADMISSION_SETTLEMENT_MS = 62_000;
const FAILURE_REPORT_PROCESSING_TIMEOUT_MS = 120_000;
const FAILURE_REPORT_UI_TIMEOUT_MS = 30_000;
const STALE_DISPOSABLE_FAILURE_REPORT_AGE_MS = 10 * 60_000;
const DISPOSABLE_FAILURE_REPORT_ID_PREFIX = "wave22-disposable-";

/** @param {import('@playwright/test').Page} page */
async function monitoredDomains(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domains = body?.data?.domains;
  if (!Array.isArray(domains) || domains.some((item) => typeof item?.domain !== "string")) {
    throw new Error("The monitored-domain response was invalid.");
  }
  return domains.map((item) => item.domain).filter(Boolean);
}

/** @param {import('@playwright/test').Page} page */
async function monitoredDomainWithReports(page) {
  const domains = await monitoredDomains(page);
  for (const domain of domains) {
    const response = await page.request.get(
      `/api/v1/report-surface?policyDomain=${encodeURIComponent(domain)}&limit=1`,
      { headers: { accept: "application/json" } },
    );
    expect(response.ok()).toBe(true);
    const body = await response.json();
    if (Array.isArray(body?.data?.reports) && body.data.reports.length > 0) return domain;
  }
  throw new Error("No monitored domain has retained report evidence for deployed-person proof.");
}

/** @param {import('@playwright/test').Page} page */
async function monitoredDomainWithAssessments(page) {
  const domains = await monitoredDomains(page);
  for (const domain of domains) {
    const response = await page.request.get(
      `/api/v1/assessments?policyDomain=${encodeURIComponent(domain)}&limit=1`,
      { headers: { accept: "application/json" } },
    );
    expect(response.ok()).toBe(true);
    const body = await response.json();
    if (Array.isArray(body?.data?.assessments) && body.data.assessments.length > 0) return domain;
  }
  throw new Error(
    "No monitored domain has retained assessment evidence for deployed-person proof.",
  );
}

/** @param {import('@playwright/test').Page} page */
async function globalUnresolvedPayloadCount(page) {
  const response = await page.request.get("/api/v1/diagnostics", {
    headers: { accept: "application/json" },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const count = body?.data?.diagnostics?.totals?.activeUnresolvedPayloads?.currentWindow;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new Error("The global unresolved-payload diagnostic was invalid.");
  }
  return count;
}

/**
 * These cover the workflows a person could not complete before Wave 17. Each one
 * drives the deployed application the way an operator does, because every defect
 * they cover passed the unit suite while the product was unusable.
 */

test("an operator reaches real report results by choosing a monitored domain", async ({ page }) => {
  // Start where a person starts, so a dead end anywhere on the route fails here.
  await page.goto("/");
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page).toHaveURL(/\/reports/);

  const policyDomain = await monitoredDomainWithReports(page);
  const picker = page.getByRole("region", { name: "Reports domain scope", exact: true });
  await expect(picker).toBeVisible();
  await picker.getByLabel("Domain scope").selectOption(policyDomain);
  await picker.getByRole("button", { name: "Apply scope", exact: true }).click();

  // The choice must survive in the URL so the view is linkable and reloadable.
  await expect(page).toHaveURL(/[?&]policyDomain=/);
  await expect(picker.getByLabel("Domain scope")).toHaveValue(policyDomain);

  // Assert on the report surface itself. A non-empty main would still pass on
  // the dead end this test exists to catch, because the picker is in main too.
  await expect(page.locator('[aria-label="Report views"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[aria-label="Scrollable report table"]')).toBeVisible({
    timeout: 30_000,
  });

  await page.reload();
  await expect(picker.getByLabel("Domain scope")).toHaveValue(policyDomain);
});

test("an operator reaches real assessment results by choosing a monitored domain", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Assessments", exact: true }).click();
  await expect(page).toHaveURL(/\/assessments/);

  const policyDomain = await monitoredDomainWithAssessments(page);
  const picker = page.getByRole("region", { name: "Assessments domain scope", exact: true });
  await expect(picker).toBeVisible();
  await picker.getByLabel("Domain scope").selectOption(policyDomain);
  await picker.getByRole("button", { name: "Apply scope", exact: true }).click();

  await expect(page).toHaveURL(/[?&]policyDomain=/);
  await expect(picker.getByLabel("Domain scope")).toHaveValue(policyDomain);

  // The scored assessment is the result the operator came for.
  await expect(page.locator('[aria-label="Assessment score"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: policyDomain, exact: true })).toBeVisible();
});

test("a person downloads a bounded export and cannot apply finding filters to reports", async ({
  page,
}) => {
  await page.goto("/data-export");
  const screen = page.locator('[data-screen="bulk-export"]');
  await expect(screen.getByRole("heading", { name: "Data export", exact: true })).toBeVisible({
    timeout: 30_000,
  });

  await screen.getByLabel("Data to export").selectOption("findings");
  await expect(screen.getByLabel("Finding status (optional)")).toBeVisible();
  await expect(screen.getByLabel("Finding severity (optional)")).toBeVisible();
  await screen.getByLabel("Finding status (optional)").selectOption("skipped");
  await screen.getByLabel("Finding severity (optional)").selectOption("warn");

  await screen.getByLabel("Data to export").selectOption("reports");
  await expect(screen.getByLabel("Finding status (optional)")).toHaveCount(0);
  await expect(screen.getByLabel("Finding severity (optional)")).toHaveCount(0);
  await screen.getByLabel("Format").selectOption("json");
  await screen.getByLabel("Maximum rows").fill("1");

  const download = page.waitForEvent("download");
  await screen.getByRole("button", { name: "Download export", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("reports.json");
  await expect(screen.getByRole("status")).toHaveText("reports.json download started.");
});

test("a person reaches the report index, canonical detail and privacy-reduced receipt evidence", async ({
  page,
}) => {
  const policyDomain = await monitoredDomainWithReports(page);
  const indexResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/reports" &&
      response.request().method() === "GET",
  );
  await page.goto(`/reports?policyDomain=${encodeURIComponent(policyDomain)}`);
  expect((await indexResponse).ok()).toBe(true);
  const screen = page.locator('[data-screen="reports"]');
  await expect(screen.getByLabel("Report archive index coverage")).toBeVisible({ timeout: 30_000 });
  const review = screen.getByRole("button", { name: "Receipt evidence", exact: true }).first();
  await expect(review).toBeVisible();
  const detailResponse = page.waitForResponse(
    (response) =>
      /^\/api\/v1\/reports\/\d+$/u.test(new URL(response.url()).pathname) &&
      response.request().method() === "GET",
  );
  const evidenceResponse = page.waitForResponse(
    (response) =>
      /^\/api\/v1\/reports\/\d+\/evidence$/u.test(new URL(response.url()).pathname) &&
      response.request().method() === "GET",
  );
  await review.click();
  expect((await detailResponse).ok()).toBe(true);
  expect((await evidenceResponse).ok()).toBe(true);

  const evidence = screen.locator("#report-evidence-detail");
  await expect(evidence).toBeFocused();
  await expect(
    evidence.getByRole("heading", { name: /^Receipt evidence for report \d+$/u }),
  ).toBeVisible();
  await expect(evidence.getByLabel("Canonical report summary")).toBeVisible();
  await expect(evidence.getByText("Recorded at receipt", { exact: true })).toBeVisible();
  await expect(evidence.getByText("SHA-256", { exact: true })).toBeVisible();
  await expect(evidence.getByText("Stored byte size", { exact: true })).toBeVisible();
  await expect(evidence.getByText("Object key", { exact: true })).toHaveCount(0);
  await expect(evidence.getByText("Envelope sender", { exact: true })).toHaveCount(0);
  await expect(evidence.getByText("Source event ID", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(evidence).toHaveCount(0);
  await expect(review).toBeFocused();
});

test("domain-keyed synthetic triage is isolated, observed, and resolved without deleting evidence", async ({
  page,
}) => {
  test.setTimeout(
    SYNTHETIC_TRIAGE_PAIR_OBSERVATION_MS +
      SYNTHETIC_TRIAGE_BASELINE_SETTLEMENT_MS +
      SYNTHETIC_TRIAGE_WORKFLOW_OVERHEAD_MS,
  );
  const domains = await monitoredDomains(page);
  if (domains.length < 2) {
    throw new Error("Two monitored domains are required for cross-domain triage proof.");
  }
  const [policyDomain, otherDomain] = domains;
  const globalUnresolvedBaseline = await globalUnresolvedPayloadCount(page);
  const triageRows = () => page.locator('li[aria-labelledby^="triage-item-"]');
  /** @param {string} domain */
  const openTriage = async (domain) => {
    await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`);
    const screen = page.locator('[data-screen="reports"]');
    await expect(screen.locator('[aria-label="Report views"]')).toBeVisible({ timeout: 30_000 });
    await screen.getByRole("tab", { name: "Needs triage", exact: true }).click();
    const disclosure = screen.locator("summary", { hasText: "Why a payload needs triage" });
    await disclosure.focus();
    await page.keyboard.press("Enter");
    const explanation = screen.locator("#triage-explanation-content");
    await expect(explanation).toBeVisible();
    await expect(explanation).toContainText(
      "Rows received before domain-scoped triage recording are excluded",
    );
  };

  await openTriage(policyDomain);
  const selectedBaseline = await triageRows().count();
  const internalFailureRows = () =>
    triageRows()
      .filter({ hasText: "Processing failure" })
      .filter({ hasText: "report_metadata.email" });
  const matchingBaseline = await internalFailureRows().count();
  await openTriage(otherDomain);
  const otherBaseline = await triageRows().count();
  await openTriage(policyDomain);

  const reportId = `wave22-domain-keyed-${String(Date.now())}`;
  const malformedAfterParse = `<feedback>
    <report_metadata><org_name>Synthetic Reporter</org_name><report_id>${reportId}</report_id><date_range><begin>1786924800</begin><end>1787011200</end></date_range></report_metadata>
    <policy_published><domain>${policyDomain}</domain><p>none</p></policy_published>
    <record><row><source_ip>192.0.2.201</source_ip><count>1</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>${policyDomain}</header_from></identifiers><auth_results/></record>
  </feedback>`;
  await page.getByRole("tab", { name: "Ingested reports", exact: true }).click();
  const importResponsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/reports/import" &&
      response.request().method() === "POST",
  );
  await page.getByLabel("Select report files").setInputFiles({
    name: "wave22-domain-keyed.xml",
    mimeType: "application/xml",
    buffer: Buffer.from(malformedAfterParse),
  });
  await expect(
    page.locator('[role="status"]').filter({ hasText: "Queued for parsing." }),
  ).toBeVisible({ timeout: 30_000 });
  const importResponse = await importResponsePromise;
  expect(importResponse.status()).toBe(202);
  const importBody = await importResponse.json();
  const objectKey = importBody?.data?.import?.objectKey;
  if (typeof objectKey !== "string" || objectKey.length === 0) {
    throw new Error("The synthetic import did not return its unique archive object key.");
  }

  await expect
    .poll(
      async () => {
        const response = await page.request.get(
          `/api/v1/report-surface?policyDomain=${encodeURIComponent(policyDomain)}&limit=100`,
          { headers: { accept: "application/json" } },
        );
        if (!response.ok()) return [];
        const body = await response.json();
        /** @type {Array<{objectKey?: unknown, errorCode?: unknown, kind?: unknown}>} */
        const items = Array.isArray(body?.data?.triageItems) ? body.data.triageItems : [];
        return items
          .filter(
            (row) =>
              row?.objectKey === objectKey &&
              row?.errorCode === "broken-invariant" &&
              row?.kind === "processing-failure",
          )
          .map((row) => String(row.kind))
          .sort();
      },
      { timeout: SYNTHETIC_TRIAGE_PAIR_OBSERVATION_MS, intervals: [5_000] },
    )
    .toEqual(["processing-failure"]);
  await openTriage(policyDomain);
  await expect(triageRows()).toHaveCount(selectedBaseline + 1);
  await expect(internalFailureRows()).toHaveCount(matchingBaseline + 1);

  await expect
    .poll(
      async () => {
        const response = await page.request.post("/api/v1/reports/synthetic-control/resolve", {
          headers: { accept: "application/json", "content-type": "application/json" },
          data: { objectKey },
        });
        if (!response.ok()) {
          expect(response.status()).toBe(404);
          return null;
        }
        return response.json();
      },
      { timeout: SYNTHETIC_TRIAGE_PAIR_OBSERVATION_MS, intervals: [5_000] },
    )
    .toMatchObject({
      data: {
        resolution: {
          status: "resolved",
          objectKey,
          reason: "deployed-browser-synthetic-control",
          rows: [
            {
              kind: "processing-failure",
              attachmentIndex: 0,
              errorCode: "broken-invariant",
              status: "resolved",
            },
            {
              kind: "dead-letter",
              attachmentIndex: -1,
              errorCode: "broken-invariant",
              status: "resolved",
            },
          ],
        },
      },
    });

  await page.goto("about:blank");
  await expect
    .poll(() => globalUnresolvedPayloadCount(page), {
      timeout: SYNTHETIC_TRIAGE_BASELINE_SETTLEMENT_MS,
      intervals: [5_000],
    })
    .toBe(globalUnresolvedBaseline);
  await openTriage(policyDomain);
  await expect(triageRows()).toHaveCount(selectedBaseline);
  await openTriage(otherDomain);
  await expect(triageRows()).toHaveCount(otherBaseline);
});

test("a person opens, cancels and deletes only disposable failure reports", async ({ page }) => {
  // Keep the outer deadline larger than the named phase budgets so a cleanup failure cannot mask
  // whether admission settlement, processing, rendering, or interaction failed first.
  test.setTimeout(420_000);
  page.setDefaultTimeout(FAILURE_REPORT_UI_TIMEOUT_MS);
  // The preceding domain-triage workflow deliberately polls the authenticated API. Give this
  // destructive workflow a clean admission window before its first request so its multi-request
  // report screen cannot be partially mounted by the shared identity's production limiter.
  await test.step("wait for a clean authenticated-api admission window", async () => {
    await page.waitForTimeout(FAILURE_REPORT_ADMISSION_SETTLEMENT_MS);
  });
  const [policyDomain] = await monitoredDomains(page);
  if (!policyDomain) throw new Error("No monitored domain is available for failure-report proof.");
  const template = await readFile(
    new URL("../test/fixtures/ingest/failure/standard-feedback-report.eml", import.meta.url),
    "utf8",
  );
  const route = `/reports?policyDomain=${encodeURIComponent(policyDomain)}`;
  const failureRows = () => page.locator('section[aria-labelledby="failure-reports-heading"] li');
  class TransientFailureReportQueryError extends Error {}

  /** @returns {Promise<Array<{id: number, receivedAt: string, sourceIp: string | null, originalEnvelopeId: string | null}>>} */
  const listFailureReportsThroughApi = async () => {
    const parameters = new URLSearchParams({ policyDomain, limit: "100" });
    let response;
    try {
      response = await page.request.get(`/api/v1/report-surface?${parameters.toString()}`, {
        headers: { accept: "application/json" },
      });
    } catch (error) {
      throw new TransientFailureReportQueryError("Failure-report settlement request failed.", {
        cause: error,
      });
    }
    if (!response.ok()) {
      throw new TransientFailureReportQueryError(
        `Failure-report settlement query returned HTTP ${String(response.status())}.`,
      );
    }
    let body;
    try {
      body = await response.json();
    } catch (error) {
      throw new TransientFailureReportQueryError(
        "Failure-report settlement query returned invalid JSON.",
        { cause: error },
      );
    }
    const reports = body?.data?.failureReports;
    if (
      body?.status !== "ok" ||
      !Array.isArray(reports) ||
      reports.some(
        (report) =>
          !Number.isSafeInteger(report?.id) ||
          report.id < 1 ||
          typeof report.receivedAt !== "string" ||
          (report.sourceIp !== null && typeof report.sourceIp !== "string") ||
          (report.originalEnvelopeId !== null && typeof report.originalEnvelopeId !== "string"),
      )
    ) {
      throw new Error("The failure-report settlement response was invalid.");
    }
    return reports;
  };

  /** @param {Array<{id: number}>} reports */
  const deleteFailureReportsThroughApi = async (reports) => {
    for (const report of reports) {
      const response = await page.request.delete(
        `/api/v1/failure-reports/${encodeURIComponent(String(report.id))}`,
        { headers: { accept: "application/json" } },
      );
      const body = await response.json().catch(() => null);
      if (
        !response.ok() ||
        body?.status !== "ok" ||
        body?.data?.purge?.status !== "purged" ||
        body.data.purge.reportId !== report.id
      ) {
        throw new Error(
          `Disposable failure-report cleanup returned HTTP ${String(response.status())}.`,
        );
      }
    }
  };

  await test.step("remove stale disposable rows left by interrupted browser runs", async () => {
    const staleBefore = Date.now() - STALE_DISPOSABLE_FAILURE_REPORT_AGE_MS;
    const staleReports = (await listFailureReportsThroughApi()).filter(
      (report) =>
        report.sourceIp?.startsWith("192.0.2.") === true &&
        report.originalEnvelopeId?.startsWith(DISPOSABLE_FAILURE_REPORT_ID_PREFIX) === true &&
        Date.parse(report.receivedAt) <= staleBefore,
    );
    await deleteFailureReportsThroughApi(staleReports);
  });

  await page.goto(route);
  const screen = page.locator('[data-screen="reports"]');
  await expect(screen.locator('[aria-label="Report views"]')).toBeVisible({
    timeout: FAILURE_REPORT_UI_TIMEOUT_MS,
  });
  await screen.getByRole("tab", { name: "Needs triage", exact: true }).click();
  const baselineRowLabels = await failureRows()
    .locator("article")
    .evaluateAll((articles) =>
      articles
        .map((article) => article.getAttribute("aria-labelledby"))
        .filter((label) => label !== null),
    );
  const occupiedSources = new Set(
    (await failureRows().getByRole("heading").allTextContents()).map(
      (heading) => heading.split(" ·", 1)[0],
    ),
  );
  let sourceSuffix = 1;
  while (
    sourceSuffix < 254 &&
    (occupiedSources.has(`192.0.2.${String(sourceSuffix)}`) ||
      occupiedSources.has(`192.0.2.${String(sourceSuffix + 1)}`))
  ) {
    sourceSuffix += 2;
  }
  if (sourceSuffix >= 254) throw new Error("No disposable source-address pair is available.");
  /** @type {[string, string]} */
  const sources = [`192.0.2.${String(sourceSuffix)}`, `192.0.2.${String(sourceSuffix + 1)}`];
  const disposableRunId = `${DISPOSABLE_FAILURE_REPORT_ID_PREFIX}${String(Date.now())}`;
  const originalEnvelopeIds = sources.map((_, index) => `${disposableRunId}-${String(index)}`);
  const payloads = sources.map((source, index) => {
    const originalEnvelopeId = originalEnvelopeIds[index];
    if (originalEnvelopeId === undefined) throw new Error("Disposable report identity is missing.");
    return {
      name: `wave22-disposable-failure-${String(index + 1)}.eml`,
      mimeType: "message/rfc822",
      buffer: Buffer.from(
        template
          .replace("Reported-Domain: example.invalid", `Reported-Domain: ${policyDomain}`)
          .replace("Source-IP: 192.0.2.55", `Source-IP: ${source}`)
          .replace("synthetic-feedback-001", originalEnvelopeId),
      ),
    };
  });
  /** @param {string} source */
  const rowFor = (source) =>
    failureRows().filter({
      has: page.locator(`article[data-failure-report-source="${source}"]`),
    });
  const expectBaselineRowsPreserved = async () => {
    for (const label of baselineRowLabels) {
      await expect(page.locator(`article[aria-labelledby="${label}"]`)).toHaveCount(1);
    }
  };
  const openFailureTab = async () => {
    await page.goto(route);
    const mounted = page.locator('[data-screen="reports"]');
    await expect(mounted.locator('[aria-label="Report views"]')).toBeVisible({
      timeout: FAILURE_REPORT_UI_TIMEOUT_MS,
    });
    await mounted.getByRole("tab", { name: "Needs triage", exact: true }).click();
  };
  /** @param {string} source */
  const deleteThroughUi = async (source) => {
    const row = rowFor(source);
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: "Open failure report", exact: true }).click();
    const detail = page.locator("#failure-report-detail");
    await expect(detail).toBeFocused();
    await detail.getByRole("button", { name: "Delete failure report", exact: true }).click();
    const dialog = detail.getByRole("alertdialog");
    await expect(dialog).toBeFocused();
    await expect(dialog).toContainText("raw archived object");
    await dialog.getByRole("button", { name: "Permanently delete report", exact: true }).click();
    await expect(rowFor(source)).toHaveCount(0);
  };

  let primaryError;
  try {
    await test.step("submit two disposable failure reports", async () => {
      await screen.getByRole("tab", { name: "Ingested reports", exact: true }).click();
      await screen.getByLabel("Select report files").setInputFiles(payloads);
      await expect(
        screen.locator('[role="status"]').filter({ hasText: "Queued for parsing." }),
      ).toHaveCount(2, { timeout: FAILURE_REPORT_UI_TIMEOUT_MS });
    });

    await test.step("wait for both imported failure reports in the authenticated API", async () => {
      await expect
        .poll(
          async () => {
            try {
              const visibleEnvelopeIds = new Set(
                (await listFailureReportsThroughApi()).map((report) => report.originalEnvelopeId),
              );
              return originalEnvelopeIds.map((id) => visibleEnvelopeIds.has(id));
            } catch (error) {
              if (!(error instanceof TransientFailureReportQueryError)) throw error;
              return [false, false];
            }
          },
          { timeout: FAILURE_REPORT_PROCESSING_TIMEOUT_MS, intervals: [5_000] },
        )
        .toEqual([true, true]);
    });
    await test.step("render both imported failure reports in the Needs triage tab", async () => {
      await openFailureTab();
      await Promise.all(
        sources.map((source) =>
          expect(rowFor(source)).toHaveCount(1, { timeout: FAILURE_REPORT_UI_TIMEOUT_MS }),
        ),
      );
    });

    await test.step("open one failure report and cancel its destructive confirmation", async () => {
      const first = rowFor(sources[0]);
      await first.getByRole("button", { name: "Open failure report", exact: true }).click();
      const detail = page.locator("#failure-report-detail");
      await expect(detail).toBeFocused();
      await expect(detail).not.toContainText("discarded human-readable body marker");
      await expect(detail).not.toContainText("discarded outer subject marker");
      await expect(detail).not.toContainText("discarded-local-part");
      await detail.getByRole("button", { name: "Delete failure report", exact: true }).click();
      const dialog = detail.getByRole("alertdialog");
      await dialog.getByRole("button", { name: "Keep report", exact: true }).click();
      await expect(detail).toBeFocused();
      await expect(first).toHaveCount(1);
    });

    await test.step("exercise the bounded domain purge without deleting reports", async () => {
      let boundedPurgeRequests = 0;
      await page.route("**/api/v1/failure-reports?*", async (routeHandler) => {
        if (routeHandler.request().method() !== "DELETE") return routeHandler.continue();
        boundedPurgeRequests += 1;
        await routeHandler.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "ok",
            data: { purge: { purgedReportIds: [], hasMore: false } },
          }),
        });
      });
      const detail = page.locator("#failure-report-detail");
      await detail.getByRole("button", { name: "Close detail", exact: true }).click();
      await screen
        .getByRole("button", { name: "Purge failure reports for this domain", exact: true })
        .click();
      const purgeDialog = screen.getByRole("alertdialog");
      await expect(purgeDialog).toBeFocused();
      await expect(purgeDialog).toContainText("up to 16 failure reports");
      await purgeDialog.getByLabel(`Type ${policyDomain} to confirm`).fill(policyDomain);
      await purgeDialog
        .getByRole("button", { name: "Purge up to 16 failure reports", exact: true })
        .click();
      await expect(screen.getByRole("status")).toContainText(
        "0 failure reports were permanently deleted",
      );
      expect(boundedPurgeRequests).toBe(1);
      await expect(rowFor(sources[0])).toHaveCount(1);
      await expect(rowFor(sources[1])).toHaveCount(1);
      await expectBaselineRowsPreserved();
      await page.unroute("**/api/v1/failure-reports?*");
    });

    await test.step("delete only the two exact disposable failure reports", async () => {
      await deleteThroughUi(sources[0]);
      await expect(rowFor(sources[1])).toHaveCount(1);
      await deleteThroughUi(sources[1]);
      await expectBaselineRowsPreserved();
    });
  } catch (error) {
    primaryError = error;
  }
  let cleanupError;
  try {
    if (!page.isClosed()) await page.unrouteAll({ behavior: "ignoreErrors" });
    const disposableIds = new Set(originalEnvelopeIds);
    const remaining = (await listFailureReportsThroughApi()).filter((report) =>
      report.originalEnvelopeId === null ? false : disposableIds.has(report.originalEnvelopeId),
    );
    await deleteFailureReportsThroughApi(remaining);
  } catch (error) {
    cleanupError = error;
  }
  if (primaryError !== undefined && cleanupError !== undefined) {
    throw new AggregateError(
      [primaryError, cleanupError],
      "The failure-report workflow and its disposable-row cleanup both failed.",
    );
  }
  if (primaryError !== undefined) throw primaryError;
  if (cleanupError !== undefined) throw cleanupError;
});

test("the header no longer offers a search control that does nothing", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: /search/i })).toHaveCount(0);
  await expect(page.getByPlaceholder(/search/i)).toHaveCount(0);

  // The shortcut must be unregistered too, or it silently swallows the chord.
  const before = page.url();
  await page.keyboard.press("ControlOrMeta+k");
  await page.waitForTimeout(500);
  expect(page.url()).toBe(before);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("diagnostics separates payload totals, provenance and lifecycle annotations", async ({
  page,
}) => {
  await page.goto("/diagnostics");
  const main = page.locator("main");

  // Wait for a measured figure rather than for the loading state to clear: the
  // loading state carries its text in its accessible name, so a textContent
  // check passes while the surface is still empty.
  await expect(main.getByText(/^\d+$/).first()).toBeVisible({ timeout: 30_000 });

  // Judge each headline metric on its own. An aggregate text check passes when
  // a single figure is real and every other one is a bare Unknown, which is the
  // page the stub produced.
  const metrics = [
    "Received items matched to monitored domains (30d)",
    "Payloads with accepted report children",
    "Active unresolved payloads",
    "Accepted report children",
    "Resolved classification records",
  ];

  for (const metric of metrics) {
    const card = main.locator(".stat-card", { hasText: metric }).first();
    await expect(card, `${metric} is missing`).toBeVisible();
    const value = ((await card.textContent()) ?? "").replace(metric, "").trim();

    // A metric is acceptable when it is measured, or when it says why it is not.
    // A bare "Unknown" is neither.
    const measured = /\d/.test(value);
    const explained = /cannot be attributed|is unavailable/.test(value);
    expect(
      measured || explained,
      `${metric} reported "${value}" with no figure and no reason`,
    ).toBe(true);
  }

  // Guard the semantic split itself. A set of numeric cards can still pass
  // while lifecycle rows and provenance are silently collapsed into one total.
  const provenance = main.getByRole("heading", { name: "Active unresolved provenance" });
  const lifecycle = main.getByRole("heading", { name: "Lifecycle annotations" });
  await expect(provenance).toBeVisible();
  await expect(lifecycle).toBeVisible();
  await expect(
    main.getByText("Standards-shaped parser or routing gap", { exact: true }),
  ).toBeVisible();
  await expect(main.getByText("Unavailable", { exact: true })).toBeVisible();
  await expect(
    main.getByText("These annotations can overlap. They do not form a grand total.", {
      exact: true,
    }),
  ).toBeVisible();

  const retained = main.locator(
    'section[aria-labelledby="retained-payload-classification-heading"]',
  );
  await expect(
    retained.getByRole("heading", { name: "Retained payload classification", exact: true }),
  ).toBeVisible();
  await expect(
    retained.getByText(
      "Origin and authentication provenance are unavailable, so structure identifies a processing candidate, not a sender.",
    ),
  ).toBeVisible();
  for (const category of [
    "Standards-shaped, no stored child",
    "Accepted-child lifecycle history",
    "Explicit hardening rejection",
    "Attachment-free or non-report",
    "Opaque retry or unavailable",
  ]) {
    const card = retained.locator(".panel", { hasText: category });
    await expect(card, `${category} is missing`).toBeVisible();
    await expect(card.locator(".stat-card-value"), `${category} has no measured count`).toHaveText(
      /^\d+$/u,
    );
  }
});

test("an explanation is reachable by keyboard on every view that carries one", async ({ page }) => {
  test.setTimeout(420_000);
  // The destructive report workflow immediately before this one exercises many authenticated
  // requests. Start the all-routes explanation sweep in a fresh production admission window.
  await page.waitForTimeout(62_000);
  const surfaces = [
    { path: "/", screen: "overview" },
    { path: "/domains", screen: "domains" },
    { path: "/rollout", screen: "rollout" },
    { path: "/scheduled-exports", screen: "scheduled-exports" },
  ];
  let proven = 0;

  for (const [index, surface] of surfaces.entries()) {
    // A full navigation mounts the application shell and its live-data requests again. The shared
    // production identity can also be used by another exact-head proof while this sweep is running,
    // so a two-route budget is not a stable boundary: CI run 32905566141 still reached rollout with
    // its data request rejected after that batching. Give every route a fresh admission window
    // rather than treating a rate-limited loading/error wrapper as evidence about its explanations.
    if (index > 0) {
      await page.goto("about:blank");
      await page.waitForTimeout(62_000);
    }
    await page.goto(surface.path);

    // Wait for this route's named screen before selecting its explanation. The
    // application shell survives navigation, so a page-wide locator can bind
    // to a disclosure from the previous route while the new one mounts lazily.
    const screen = page.locator(`[data-screen="${surface.screen}"]`);
    await expect(screen, `${surface.path} did not mount its screen`).toBeVisible({
      timeout: 30_000,
    });
    const details = screen.locator("details.explanation").first();
    await expect(details).toBeVisible({ timeout: 30_000 });
    const summary = details.locator("> summary");
    await expect(details).not.toHaveAttribute("open", /.*/);

    // Keyboard, not hover: an operator using a keyboard or a screen reader must
    // be able to reach the explanation at the point of use.
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(details).toHaveAttribute("open", /.*/);
    const revealed = (await details.locator(".explanation-content").textContent()) ?? "";
    expect(revealed.trim().length).toBeGreaterThan(0);
    proven += 1;
  }

  expect(proven).toBeGreaterThan(0);
});

test("no rendered text collides with other text on the monitored domains list", async ({
  page,
}) => {
  for (const width of [1280, 1440, 1920]) {
    // Size the viewport before loading: this layout is measured at paint time,
    // and resizing afterwards can report a stale, empty panel.
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/domains");

    // Guard against a vacuous pass: nothing overlaps on a panel with no rows.
    const panel = page.locator(".domain-list-panel");
    await expect(panel).toBeVisible({ timeout: 30_000 });
    const rows = panel.locator(".domain-list-row");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count()).toBeGreaterThan(0);
    const painted = await panel.evaluate(
      /** @param {Element} node */
      (node) =>
        [...node.querySelectorAll("*")].filter(
          (element) => element.children.length === 0 && (element.textContent ?? "").trim(),
        ).length,
    );
    expect(painted, `no domain rows rendered at ${width}px`).toBeGreaterThan(10);

    const collisions = await page.evaluate(() => {
      // Skip anything the browser is not painting, including the collapsed
      // content of a <details>, which still reports a layout box.
      /** @param {Element} element */
      const isHidden = (element) => {
        /** @type {Element | null} */
        let node = element;
        while (node) {
          if (node.nodeType === 1) {
            const style = getComputedStyle(node);
            if (
              style.contentVisibility === "hidden" ||
              style.visibility === "hidden" ||
              style.display === "none"
            ) {
              return true;
            }
            if (node.tagName === "DETAILS" && !node.hasAttribute("open")) {
              if (!node.querySelector("summary")?.contains(element)) return true;
            }
          }
          node = node.parentElement;
        }
        return false;
      };

      const boxes = [...document.querySelectorAll(".domain-list-panel *")]
        .filter((e) => e.children.length === 0 && (e.textContent ?? "").trim() && !isHidden(e))
        .map((e) => ({
          text: (e.textContent ?? "").trim().slice(0, 40),
          rect: e.getBoundingClientRect(),
        }))
        .filter((o) => o.rect.width > 0 && o.rect.height > 0);

      /** @type {string[]} */
      const found = [];
      for (const [index, first] of boxes.entries()) {
        for (const second of boxes.slice(index + 1)) {
          const a = first.rect;
          const b = second.rect;
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 4 && overlapY > 4) {
            found.push(`"${first.text}" overlaps "${second.text}"`);
          }
        }
      }
      return found;
    });

    expect(collisions, `overlapping text at ${width}px`).toEqual([]);
  }
});

test("scheduled export rows present each field distinctly and announce it clearly", async ({
  page,
}) => {
  for (const width of [1280, 1440, 1920]) {
    // Size the viewport before loading. Measuring after a resize can report the
    // layout the previous width produced.
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/scheduled-exports");

    // Guard against a vacuous pass: an empty page has no fields to concatenate.
    await expect(page.locator("[data-field]").first()).toBeVisible({ timeout: 30_000 });

    const fields = await page.evaluate(() =>
      [...document.querySelectorAll("[data-field]")].map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          field: element.getAttribute("data-field"),
          x: rect.x,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
        };
      }),
    );

    expect(fields.length, `no scheduled-export fields rendered at ${width}px`).toBeGreaterThan(4);

    // Every field must occupy its own box. Concatenation shows up as a zero
    // width or as two fields sharing the same horizontal space on one line.
    for (const field of fields) {
      expect(field.width, `${field.field} has no width at ${width}px`).toBeGreaterThan(0);
    }

    const collisions = [];
    for (const [index, first] of fields.entries()) {
      for (const second of fields.slice(index + 1)) {
        const overlapX = Math.min(first.right, second.right) - Math.max(first.x, second.x);
        const overlapY = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top);
        if (overlapX > 4 && overlapY > 4) {
          collisions.push(`${first.field} overlaps ${second.field}`);
        }
      }
    }
    expect(collisions, `overlapping scheduled-export fields at ${width}px`).toEqual([]);
  }

  // A field separated only by layout is still one run of text to a screen
  // reader, so each control has to carry a name that separates them. Do not
  // test for a comma anywhere in the name: the formatted timestamp contains
  // one of its own, which makes that check pass on a fully concatenated name.
  const downloads = await page.evaluate(() =>
    [...document.querySelectorAll("main a[download]")].map((element) => ({
      filename: element.getAttribute("download") ?? "",
      name: element.getAttribute("aria-label") ?? (element.textContent ?? "").trim(),
    })),
  );
  expect(downloads.length, "no download links rendered").toBeGreaterThan(0);
  for (const { filename, name } of downloads) {
    const segments = name.split(",").map((segment) => segment.trim());
    expect(
      segments.some((segment) => segment.endsWith(filename)),
      `"${name}" does not announce ${filename} as a field of its own`,
    ).toBe(true);

    // Every other field must be its own segment too, or the name is only
    // partly separated.
    expect(
      segments.length,
      `"${name}" does not separate filename, format, size and timestamp`,
    ).toBeGreaterThanOrEqual(4);
  }
});

test("point-of-use throughput explanations state the domain consequence", async ({ page }) => {
  await page.goto("/diagnostics");
  const screen = page.locator('[data-screen="diagnostics"]');
  await expect(screen.getByRole("heading", { name: "Diagnostics", exact: true })).toBeVisible({
    timeout: 30_000,
  });

  const population = screen.locator('[aria-label="Pipeline totals"] .stat-card');
  await expect(population.first()).toBeVisible();
  expect(await population.count()).toBeGreaterThan(0);

  const region = screen.locator('[data-point-of-use-explanation="pipeline-throughput-states"]');
  await expect(region).toBeVisible();
  const disclosure = region.locator("details#throughput-state-explanation");
  const summary = disclosure.locator("> summary");
  await expect(summary).toHaveAccessibleName("What each throughput state means");
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("open", /.*/);
  await expect(disclosure.locator(".explanation-content")).toContainText(
    "the pipeline lacks enough evidence to decide",
  );
  await expect(disclosure.locator(".explanation-content")).toContainText(
    "never treated as a healthy result",
  );
});

test("schedule actions belong to the selected schedule, not its downloads", async ({ page }) => {
  await page.goto("/scheduled-exports");

  // A route-only marker and non-empty schedule population prevent measuring the lazy loading shell.
  const screen = page.locator('[data-screen="scheduled-exports"]');
  const scheduleRows = screen.locator("[data-schedule-row]");
  await expect(scheduleRows.first()).toBeVisible({ timeout: 30_000 });
  expect(await scheduleRows.count(), "no schedules rendered").toBeGreaterThan(0);

  // The deployed data set has completed files; prove this is the real selected-schedule surface.
  const downloads = page.getByRole("region", { name: "Downloads", exact: true });
  await expect(downloads).toBeVisible({ timeout: 30_000 });
  const downloadRows = downloads.locator("[data-artifact-row]");
  await expect(downloadRows.first()).toBeVisible({ timeout: 30_000 });
  expect(await downloadRows.count(), "no downloads rendered").toBeGreaterThan(0);

  const selectedSchedule = page.getByRole("region", {
    name: "Selected schedule",
    exact: true,
  });
  await expect(selectedSchedule).toBeVisible();
  await expect(selectedSchedule).toHaveAccessibleName("Selected schedule");
  await expect(downloads).toHaveAccessibleName("Downloads");

  const resume = page.getByRole("button", { name: "Resume schedule", exact: true });
  const remove = page.getByRole("button", { name: "Remove schedule", exact: true });
  await expect(resume).toBeVisible();
  await expect(remove).toBeVisible();
  await expect(
    selectedSchedule.getByRole("button", { name: "Resume schedule", exact: true }),
  ).toHaveCount(1);
  await expect(
    selectedSchedule.getByRole("button", { name: "Remove schedule", exact: true }),
  ).toHaveCount(1);
  await expect(downloads.getByRole("button", { name: "Resume schedule", exact: true })).toHaveCount(
    0,
  );
  await expect(downloads.getByRole("button", { name: "Remove schedule", exact: true })).toHaveCount(
    0,
  );

  await expect(remove).toHaveAccessibleDescription(
    /Removing this schedule stops its future reports.*Already-generated download files will no longer be available from this schedule/i,
  );
  const consequencePrecedesAction = await selectedSchedule.evaluate((region) => {
    const consequence = region.querySelector("#remove-schedule-consequence");
    const action = region.querySelector('button[aria-describedby="remove-schedule-consequence"]');
    return Boolean(
      consequence &&
        action &&
        consequence.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
  expect(consequencePrecedesAction, "removal consequence does not precede the action").toBe(true);
});

test("a person safely creates, pauses, resumes and removes one throwaway schedule", async ({
  page,
}) => {
  await page.goto("/scheduled-exports");
  const screen = page.locator('[data-screen="scheduled-exports"]');
  await expect(screen.getByRole("heading", { name: "Scheduled exports", exact: true })).toBeVisible(
    {
      timeout: 30_000,
    },
  );
  const rows = screen.locator("[data-schedule-row]");
  const baselineLabels = (
    await rows.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("aria-label") ?? "").toSorted(),
    )
  ).filter(Boolean);
  const baselineWasEmpty = baselineLabels.length === 0;
  if (baselineWasEmpty) {
    await expect(screen.getByRole("heading", { name: "No scheduled exports" })).toBeVisible();
  }

  const candidates = [
    { interval: "31", time: "23:59" },
    { interval: "30", time: "23:58" },
    { interval: "29", time: "23:57" },
  ];
  const chosen = candidates.find(
    ({ interval, time }) =>
      !baselineLabels.includes(
        `All monitored domains, every ${interval} days at ${time} UTC, enabled`,
      ) &&
      !baselineLabels.includes(
        `All monitored domains, every ${interval} days at ${time} UTC, paused`,
      ),
  );
  expect(chosen, "no unique throwaway cadence remained").toBeDefined();
  if (chosen === undefined) throw new Error("no unique throwaway cadence remained");
  const enabledName = `All monitored domains, every ${chosen.interval} days at ${chosen.time} UTC, enabled`;
  const pausedName = `All monitored domains, every ${chosen.interval} days at ${chosen.time} UTC, paused`;
  /** @type {string | null} */
  let createdId = null;
  let removed = false;

  try {
    const openForm = screen.getByRole("button", { name: "Create schedule", exact: true });
    await openForm.focus();
    await page.keyboard.press("Enter");
    const form = screen
      .getByRole("heading", { name: "Create schedule", exact: true })
      .locator("..");
    await form.getByLabel("Domain scope").selectOption("policy-domain");
    await form.getByRole("textbox", { name: "Monitored domain", exact: true }).fill("not a domain");
    let createRequests = 0;
    /** @param {import('@playwright/test').Request} request */
    const countCreate = (request) => {
      if (
        new URL(request.url()).pathname === "/api/v1/scheduled-exports" &&
        request.method() === "POST"
      ) {
        createRequests += 1;
      }
    };
    page.on("request", countCreate);
    await form.getByRole("button", { name: "Create schedule", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(screen.getByRole("alert")).toHaveText("Enter a valid monitored domain.");
    expect(createRequests).toBe(0);

    await form.getByLabel("Domain scope").selectOption("all-domains");
    await form.getByLabel("Cadence").selectOption("day");
    await form.getByLabel("Every").fill(chosen.interval);
    await form.getByLabel("UTC time").fill(chosen.time);
    await form.getByLabel("First reporting date").fill("2099-12-31");
    const creation = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/scheduled-exports" &&
        response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create schedule", exact: true }).focus();
    await page.keyboard.press("Enter");
    const creationResponse = await creation;
    expect(creationResponse.status()).toBe(201);
    const creationBody = await creationResponse.json();
    expect(creationBody?.data?.schedule).toMatchObject({
      scope: { kind: "all-domains" },
      cadence: { unit: "day", interval: Number(chosen.interval), atUtc: chosen.time },
      enabled: true,
      emailChannelId: null,
    });
    createdId = creationBody?.data?.schedule?.scheduleId ?? null;
    expect(typeof createdId === "string" && createdId.length > 0).toBe(true);
    if (typeof createdId !== "string" || createdId.length === 0) {
      throw new Error("The created schedule response omitted its identifier.");
    }
    const scheduleId = createdId;
    await expect(screen.getByText("Scheduled export created.", { exact: true })).toBeVisible();

    const target = screen.locator(`[data-schedule-row][aria-label="${enabledName}"]`);
    await expect(target).toHaveCount(1);
    await target.focus();
    await page.keyboard.press("Enter");
    await expect(target).toHaveAttribute("aria-pressed", "true");
    const selected = screen.getByRole("region", { name: "Selected schedule", exact: true });
    const management = selected.getByRole("group", { name: "Schedule management", exact: true });
    await expect(management.getByRole("button", { name: "Pause schedule" })).toBeVisible();
    await expect(management.getByRole("button", { name: "Remove schedule" })).toBeVisible();
    await expect(selected).toContainText(
      "Already-generated download files will no longer be available from this schedule.",
    );

    /** @param {boolean} enabled */
    const patchFor = (enabled) =>
      page.waitForResponse(async (response) => {
        if (
          response.request().method() !== "PATCH" ||
          new URL(response.url()).pathname !==
            `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`
        ) {
          return false;
        }
        const body = await response.json();
        return (
          body?.data?.schedule?.scheduleId === scheduleId && body.data.schedule.enabled === enabled
        );
      });
    let changed = patchFor(false);
    await management.getByRole("button", { name: "Pause schedule" }).click();
    expect((await changed).status()).toBe(200);
    await expect(screen.getByText("Schedule paused.", { exact: true })).toBeVisible();
    const paused = screen.locator(`[data-schedule-row][aria-label="${pausedName}"]`);
    await expect(paused).toHaveCount(1);
    await paused.click();

    changed = patchFor(true);
    await screen.getByRole("button", { name: "Resume schedule" }).click();
    expect((await changed).status()).toBe(200);
    await expect(screen.getByText("Schedule resumed.", { exact: true })).toBeVisible();
    await expect(screen.locator(`[data-schedule-row][aria-label="${enabledName}"]`)).toHaveCount(1);

    let deleteRequests = 0;
    page.on("request", (request) => {
      if (
        request.method() === "DELETE" &&
        new URL(request.url()).pathname ===
          `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`
      ) {
        deleteRequests += 1;
      }
    });
    page.once("dialog", async (dialog) => {
      expect(dialog.message()).toContain("Completed download files will no longer be available");
      await dialog.dismiss();
    });
    await screen.getByRole("button", { name: "Remove schedule" }).click();
    expect(deleteRequests).toBe(0);
    await expect(screen.locator(`[data-schedule-row][aria-label="${enabledName}"]`)).toHaveCount(1);

    const deletion = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`,
    );
    page.once("dialog", (dialog) => dialog.accept());
    await screen.getByRole("button", { name: "Remove schedule" }).click();
    const deletionResponse = await deletion;
    expect(deletionResponse.status()).toBe(200);
    expect((await deletionResponse.json())?.data?.scheduleId).toBe(scheduleId);
    removed = true;
    await expect(screen.getByText("Scheduled export removed.", { exact: true })).toBeVisible();
    expect(
      (
        await rows.evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("aria-label") ?? "").toSorted(),
        )
      ).filter(Boolean),
    ).toEqual(baselineLabels);
    if (baselineWasEmpty) {
      await expect(screen.getByRole("heading", { name: "No scheduled exports" })).toBeVisible();
    } else {
      await expect(screen.getByRole("heading", { name: "No scheduled exports" })).toHaveCount(0);
    }
  } finally {
    if (createdId !== null && !removed) {
      await page.reload();
      const target = screen.locator(
        `[data-schedule-row][aria-label="${enabledName}"], [data-schedule-row][aria-label="${pausedName}"]`,
      );
      await expect(target).toHaveCount(1);
      await target.click();
      page.once("dialog", (dialog) => dialog.accept());
      await screen.getByRole("button", { name: "Remove schedule" }).click();
      await expect(target).toHaveCount(0);
    }
  }
});

test("sender inventory is the entry point and classification keeps its consequences and history", async ({
  page,
}) => {
  await page.goto("/sources");
  const screen = page.locator('[data-screen="sources"]');
  const inventory = screen.getByRole("region", { name: "Sender inventory", exact: true });
  await expect(inventory).toHaveAttribute("data-source-workflow", "inventory-first", {
    timeout: 30_000,
  });

  // Guard ordering/history assertions against loading or an empty inventory.
  const sourceRows = inventory.getByRole("listitem");
  await expect(sourceRows.first()).toBeVisible({ timeout: 30_000 });
  expect(await sourceRows.count(), "sender inventory was empty").toBeGreaterThan(0);

  await expect(screen.getByRole("heading", { name: "Sending sources", exact: true })).toBeVisible();
  const decision = sourceRows.first().getByLabel("Decision");
  await expect(decision).toBeVisible();
  await expect(decision.locator("option")).toHaveCount(5);

  const firstSource = sourceRows.first().locator('a[href^="/sources/"]').first();
  await expect(firstSource).toHaveAttribute("href", /^\/sources\/[^/]+$/u);
  await firstSource.click();
  await expect(page).toHaveURL(/\/sources\/[^/]+$/u);
  const drilldown = page.locator('[data-embedded-source="false"]');
  await expect(drilldown).toBeVisible({ timeout: 30_000 });
  await expect(
    drilldown.getByRole("heading", { name: "Operator decision", exact: true }),
  ).toBeVisible();
  await expect(
    drilldown.getByRole("heading", { name: "Decision history", exact: true }),
  ).toBeVisible();
  await expect(
    drilldown.getByRole("heading", { name: "Authentication history", exact: true }),
  ).toBeVisible();
});

test("alerts removes unavailable custom rule creation without leaving an accessibility dead end", async ({
  page,
}) => {
  await page.goto("/alerts");
  const screen = page.locator('[data-screen="alerts"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  const heading = screen.getByRole("heading", {
    name: "Alerts & notifications",
    exact: true,
  });
  await expect(heading).toBeVisible();

  const tablist = screen.getByRole("tablist", {
    name: "Alert settings and history",
    exact: true,
  });
  const rules = tablist.getByRole("tab", { name: "Rules", exact: true });
  const channels = tablist.getByRole("tab", { name: "Delivery channels", exact: true });
  const history = tablist.getByRole("tab", { name: "Alert history", exact: true });
  await expect(tablist.getByRole("tab")).toHaveCount(3);
  await expect(rules).toHaveAttribute("aria-selected", "true");
  await expect(screen.getByRole("tabpanel", { name: "Rules", exact: true })).toBeVisible();

  const creationName = /^(New|Create|Add) (alert )?rule$/i;
  await expect(screen.getByRole("button", { name: creationName })).toHaveCount(0);
  await expect(screen.getByRole("link", { name: creationName })).toHaveCount(0);
  await expect(screen.getByText("New rule", { exact: true })).toHaveCount(0);
  await expect(
    screen.getByText("Custom rule creation is not available yet.", { exact: true }),
  ).toHaveCount(0);
  await expect(
    heading.locator("xpath=ancestor::header[1]").locator("button, a[href], [tabindex]"),
  ).toHaveCount(0);
  await expect(screen.locator(".new-rule-unavailable")).toHaveCount(0);
  await expect(screen.locator("#new-rule-unavailable-description")).toHaveCount(0);
  await expect(
    screen.locator(
      '[aria-describedby~="new-rule-unavailable-description"], [aria-labelledby~="new-rule-unavailable-description"]',
    ),
  ).toHaveCount(0);

  await rules.focus();
  await page.keyboard.press("ArrowRight");
  await expect(channels).toBeFocused();
  await expect(channels).toHaveAttribute("aria-selected", "true");
  await expect(
    screen.getByRole("tabpanel", { name: "Delivery channels", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(history).toBeFocused();
  await expect(history).toHaveAttribute("aria-selected", "true");
  await expect(screen.getByRole("tabpanel", { name: "Alert history", exact: true })).toBeVisible();
});

test("domain rows keep the longest status and full action set usable across desktop layouts", async ({
  page,
}) => {
  await page.route("**/api/v1/domains", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const domains = body?.data?.domains;
    expect(
      Array.isArray(domains) && domains.length > 0,
      "domain population must be non-empty",
    ).toBe(true);
    domains[0].health = {
      status: "unverifiable",
      observedAt: "2026-08-24T23:59:59.000Z",
      isStale: false,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 999,
      externalAuthorization: { required: true, status: "unverifiable" },
    };
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  const mount = async () => {
    const response = page.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === "/api/v1/domains" &&
        candidate.request().method() === "GET" &&
        candidate.status() === 200,
      { timeout: 30_000 },
    );
    await page.reload();
    await response;
    const screen = page.locator('[data-screen="domains"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    const rows = screen.locator(".domain-list-row");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), "domain population must be non-empty").toBeGreaterThan(0);
    return rows.first();
  };

  await page.goto("/domains");
  for (const width of [1280, 1440, 1920]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate((value) => localStorage.setItem("trustheader-theme", value), theme);
      const row = await mount();
      await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
      await row.getByText("Health details", { exact: true }).click();

      const main = row.locator(".domain-list-row-main");
      const health = row.locator(".domain-list-health .domain-health");
      const actions = row.locator(".domain-list-actions");
      await expect(main).not.toHaveAttribute("aria-labelledby", /.*/);
      await expect(health).not.toHaveAttribute("aria-labelledby", /.*/);
      await expect(
        row.getByRole("group", {
          name: "Domain health: Records could not be checked",
          exact: true,
        }),
      ).toBeVisible();
      const healthFields = health.locator("[data-domain-health-field]");
      expect(await healthFields.count(), "health fields must render").toBeGreaterThan(0);
      for (let index = 0; index < (await healthFields.count()); index += 1) {
        await expect(healthFields.nth(index)).toHaveAttribute("aria-label", /\S/u);
        await expect(healthFields.nth(index)).not.toHaveAttribute("aria-labelledby", /.*/);
      }

      await expect(actions.locator(".button")).toHaveCount(4);
      const result = await row.evaluate((node) => {
        /** @param {Element} element */
        const box = (element) => {
          const rect = element.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        };
        const mainNode = node.querySelector(".domain-list-row-main");
        const healthNode = node.querySelector(".domain-list-health");
        const actionsNode = node.querySelector(".domain-list-actions");
        if (mainNode === null || healthNode === null || actionsNode === null) {
          throw new Error("the mounted domain row is missing a required layout region");
        }
        const actionBoxes = [...actionsNode.querySelectorAll(".button")].map(box);
        const copy = [
          ...node.querySelectorAll(
            ".domain-list-summary > strong, .domain-list-summary > small, .health-field small, .health-status-text, .domain-list-actions .button",
          ),
        ];
        const lineCounts = copy.map((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const tops = [...range.getClientRects()]
            .filter((rect) => rect.width > 0 && rect.height > 0)
            .map((rect) => rect.top)
            .toSorted((left, right) => left - right)
            .filter(
              (top, index, values) =>
                index === 0 || Math.abs(top - (values[index - 1] ?? top)) > 0.5,
            );
          return { action: element.matches(".button"), lines: tops.length };
        });
        const tracks = getComputedStyle(node)
          .gridTemplateColumns.split(/\s+/u)
          .map(Number.parseFloat);
        return {
          main: box(mainNode),
          health: box(healthNode),
          actions: box(actionsNode),
          actionBoxes,
          actionGridColumn: getComputedStyle(actionsNode).gridColumn,
          tracks,
          lineCounts,
          actionOverflow: actionsNode.scrollWidth - actionsNode.clientWidth,
          pageOverflow:
            Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) -
            document.documentElement.clientWidth,
        };
      });

      expect(result.tracks).toHaveLength(2);
      const leftTrack = result.tracks.at(0) ?? Number.NaN;
      const rightTrack = result.tracks.at(1) ?? Number.NaN;
      expect(Math.abs(leftTrack - rightTrack)).toBeLessThanOrEqual(1);
      expect(result.main.top).toBeGreaterThanOrEqual(result.health.top - 1);
      expect(result.main.bottom).toBeLessThanOrEqual(result.health.bottom + 1);
      expect(result.actionGridColumn).toBe("1 / -1");
      expect(result.actions.top).toBeGreaterThanOrEqual(
        Math.max(result.main.bottom, result.health.bottom) - 1,
      );
      const firstAction = result.actionBoxes.at(0);
      expect(firstAction).toBeDefined();
      if (firstAction === undefined) throw new Error("the domain row rendered no actions");
      expect(result.actionBoxes.every((box) => Math.abs(box.top - firstAction.top) <= 1)).toBe(
        true,
      );
      expect(
        result.actionBoxes.every((box) => Math.abs(box.bottom - firstAction.bottom) <= 1),
      ).toBe(true);
      expect(result.actionOverflow).toBeLessThanOrEqual(0);
      expect(result.pageOverflow).toBeLessThanOrEqual(0);
      expect(result.lineCounts.every(({ lines }) => lines <= 2)).toBe(true);
      expect(
        result.lineCounts.filter(({ action }) => action).every(({ lines }) => lines === 1),
      ).toBe(true);
    }
  }
});

const wave19Domain = process.env.WAVE19_DOMAIN;
const wave19State = process.env.WAVE19_DOMAIN_STATE;
/** @type {Record<string, string>} */
const wave19StateNames = {
  healthy: "Healthy",
  stale: "Check is stale",
  "action-needed": "Records need action",
  "could-not-check": "Records could not be checked",
  unchecked: "Not yet checked",
};

test("domain health state is calm, bounded, named and actionable", async ({ page }) => {
  test.setTimeout(90_000);
  expect(
    wave19Domain,
    "set WAVE19_DOMAIN to an authorised domain driven into a named state",
  ).toBeTruthy();
  expect(wave19State, "set WAVE19_DOMAIN_STATE to the domain's expected state").toBeTruthy();
  if (typeof wave19Domain !== "string" || typeof wave19State !== "string") {
    throw new Error("Wave 19 domain-health proof variables are required.");
  }
  expect(Object.hasOwn(wave19StateNames, wave19State), `unsupported state ${wave19State}`).toBe(
    true,
  );
  const stateName = wave19StateNames[wave19State];
  if (stateName === undefined) throw new Error(`unsupported state ${wave19State}`);

  await page.goto("/domains");
  for (const width of [390, 1280, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.reload();

    const route = page.locator('[data-usability-marker="domain-health-fields-v1"]');
    await expect(route).toBeVisible({ timeout: 30_000 });
    const rows = route.locator(".domain-list-row");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), "domain population must be non-empty").toBeGreaterThan(0);

    const row = rows.filter({
      has: page.getByRole("link", { name: `Open ${wave19Domain}`, exact: true }),
    });
    await expect(row).toHaveCount(1);
    await row.getByText("Health details", { exact: true }).click();
    const health = row.getByRole("group", {
      name: `Domain health: ${stateName}`,
      exact: true,
    });
    await expect(health).toBeVisible();
    await expect(health).toHaveAttribute("data-domain-health-state", wave19State);
    const fields = health.locator("[data-domain-health-field]");
    expect(await fields.count(), "health field population must be non-empty").toBeGreaterThan(0);
    const stateField = health.locator('[data-domain-health-field="state"]');
    await expect(stateField).toHaveAccessibleName(`Health state: ${stateName}`);
    await expect(stateField).toContainText(stateName);
    expect(((await stateField.locator(".health-glyph").textContent()) ?? "").trim()).not.toBe("");
    const threshold = health.locator('[data-domain-health-field="threshold"]');
    await expect(threshold).toHaveAccessibleName("Staleness threshold: 36 hours");
    await expect(threshold).toContainText("Stale after 36 hours");
    await expect(health.locator('[data-domain-health-field="observation"]')).toHaveAccessibleName(
      /^Last DNS check: .+$/u,
    );

    const geometry = await row.evaluate((node) => {
      const rowBox = node.getBoundingClientRect();
      const mainNode = node.querySelector(".domain-list-row-main");
      const healthNode = node.querySelector(".domain-list-health");
      if (mainNode === null || healthNode === null) {
        throw new Error("The domain-health row geometry is incomplete.");
      }
      const mainBox = mainNode.getBoundingClientRect();
      const healthBox = healthNode.getBoundingClientRect();
      const widths = [...healthNode.querySelectorAll("[data-domain-health-field]")].map(
        (field) => field.getBoundingClientRect().width,
      );
      const tracks = getComputedStyle(node)
        .gridTemplateColumns.split(/\s+/)
        .map((value) => Number.parseFloat(value));
      const overlaps = !(
        mainBox.right <= healthBox.left ||
        healthBox.right <= mainBox.left ||
        mainBox.bottom <= healthBox.top ||
        healthBox.bottom <= mainBox.top
      );
      return {
        row: { left: rowBox.left, right: rowBox.right },
        health: { left: healthBox.left, right: healthBox.right, width: healthBox.width },
        widths,
        tracks,
        overlaps,
      };
    });
    expect(geometry.health.width).toBeGreaterThan(0);
    expect(geometry.health.left).toBeGreaterThanOrEqual(geometry.row.left - 0.5);
    expect(geometry.health.right).toBeLessThanOrEqual(geometry.row.right + 0.5);
    expect(geometry.widths.length).toBeGreaterThan(0);
    expect(geometry.widths.every((value) => value > 0)).toBe(true);
    expect(geometry.tracks.length).toBeGreaterThan(0);
    expect(geometry.tracks.every((value) => Number.isFinite(value) && value > 0)).toBe(true);
    expect(geometry.overlaps).toBe(false);

    const verify = row.getByRole("button", {
      name: `Verify DNS for ${wave19Domain}: ${stateName}`,
      exact: true,
    });
    await expect(verify).toHaveCount(wave19State === "healthy" ? 0 : 1);
  }

  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => localStorage.setItem("trustheader-theme", value), theme);
    await page.reload();
    const themedRow = page.locator(".domain-list-row").filter({
      has: page.getByRole("link", { name: `Open ${wave19Domain}`, exact: true }),
    });
    await expect(themedRow).toHaveCount(1);
    await themedRow.getByText("Health details", { exact: true }).click();
    const field = themedRow
      .getByRole("group", { name: `Domain health: ${stateName}`, exact: true })
      .locator('[data-domain-health-field="state"]');
    await expect(field).toBeVisible();
    const ratio = await field.evaluate((node) => {
      /** @param {string} value */
      const luminance = (value) => {
        const numbers = value.match(/-?[\d.]+/g)?.map(Number) ?? [];
        if (value.startsWith("oklch(")) {
          const [L = 0, C = 0, hue = 0] = numbers;
          const radians = (hue * Math.PI) / 180;
          const a = C * Math.cos(radians);
          const b = C * Math.sin(radians);
          const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
          const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
          const s0 = L - 0.0894841775 * a - 1.291485548 * b;
          const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
          const rgb = [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
          ].map((channel) => Math.max(0, Math.min(1, channel)));
          const [red = 0, green = 0, blue = 0] = rgb;
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        }
        const rgb = value.startsWith("color(srgb")
          ? numbers.slice(0, 3)
          : numbers.slice(0, 3).map((number) => number / 255);
        const linear = rgb.map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        );
        const [red = 0, green = 0, blue = 0] = linear;
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      };
      const style = getComputedStyle(node);
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
    expect(ratio, `${theme} state-field contrast`).toBeGreaterThanOrEqual(4.5);
  }

  await page.getByRole("link", { name: `Open ${wave19Domain}`, exact: true }).click();
  const forceCheck = page.getByRole("button", {
    name: `Force DNS check for ${wave19Domain}`,
    exact: true,
  });
  await expect(forceCheck).toBeVisible();
  const verification = page.locator(".domain-verification-pill");
  await expect(verification).toBeVisible();
  const previousVerificationName = await verification.getAttribute("aria-label");
  expect(previousVerificationName, "the existing verification must name its checked time").toMatch(
    /^Health: .+; checked .+$/u,
  );
  if (previousVerificationName === null) {
    throw new Error("The existing verification must name its checked time.");
  }
  await page.waitForTimeout(1_100);
  const verificationResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/domains/${encodeURIComponent(wave19Domain)}/verify`) &&
      response.request().method() === "POST",
  );
  await forceCheck.click();
  expect((await verificationResponse).status()).toBe(200);
  await expect(verification).not.toHaveAttribute("aria-label", previousVerificationName);
  await page.goto("/domains");
  const refreshedRow = page.locator(".domain-list-row").filter({
    has: page.getByRole("link", { name: `Open ${wave19Domain}`, exact: true }),
  });
  await refreshedRow.getByText("Health details", { exact: true }).click();
  await expect(
    refreshedRow.getByRole("group", { name: `Domain health: ${stateName}`, exact: true }),
  ).toBeVisible();
});
