import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("domain detail keeps its section strip on Subdomains and returns to Records (read only)", async ({
  page,
}) => {
  /** @type {string[]} */
  const unexpectedMethods = [];
  await page.route("**/api/**", (route) => {
    const method = route.request().method();
    if (method === "GET" || method === "HEAD") return route.continue();
    unexpectedMethods.push(method);
    return route.abort();
  });
  await page.goto("/domains");
  const domainLink = page.locator('[data-v2-list="domains"] tbody th[scope="row"] a').first();
  await expect(domainLink).toBeVisible({ timeout: 30_000 });
  await domainLink.click();
  const nav = page.getByRole("navigation", { name: "Domain sections", exact: true });
  await expect(nav.getByRole("link", { name: "Records", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await nav.getByRole("link", { name: "Subdomains", exact: true }).click();
  const subdomains = page.locator('[data-screen="domain-subdomains"]');
  await expect(subdomains).toBeVisible({ timeout: 30_000 });
  // Baseline reaches the real Subdomains page but has no strip there.
  await expect(nav.locator('a[aria-current="page"]')).toHaveText("Subdomains");
  await expect(page.getByRole("link", { name: "Back to domains", exact: true })).toBeVisible();
  await nav.getByRole("link", { name: "Records", exact: true }).click();
  const table = page.getByRole("table", { name: "Required DNS records", exact: true });
  await expect(table.locator("tbody tr").first()).toBeVisible({ timeout: 30_000 });
  await expect(table.getByRole("columnheader", { name: "Observed" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Expected" })).toBeVisible();
  expect(unexpectedMethods).toEqual([]);
});

test("assessment and TLS readiness links reach the same domain's existing policy controls", async ({
  page,
}) => {
  const policyDomain = "policy.example.invalid";
  const records = `/domains/${policyDomain}`;
  const at = "2026-09-14T12:30:00.000Z";
  const policy = {
    id: "testing1",
    mode: "testing",
    mx: ["mx.example.invalid"],
    body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
    maxAge: 86400,
    createdAt: at,
    publishedAt: at,
    revision: 1,
  };
  /** @type {Record<string, unknown>} */
  const responses = {
    "/api/v1/domains": { domains: [{ domain: policyDomain }] },
    [`/api/v1${records}`]: {
      domain: {
        domain: policyDomain,
        reportAddress: "reports@example.invalid",
        ingestMode: "per-zone",
        isActive: true,
        intentionallyNonSending: null,
        requiredRecords: [],
        removal: { summary: "Reports and assessments are retained." },
      },
    },
    [`/api/v1${records}/mta-sts`]: {
      domain: policyDomain,
      state: "prepared",
      discovery: "published",
      policy,
    },
    "/api/v1/setup-journey": { policyDomain, mtaStsApplicability: "applicable" },
    "/api/v1/assessment-surface": {
      history: [],
      detail: {
        policyDomain,
        runId: 1,
        outcome: "complete",
        score: {
          derivedScore: 0,
          grade: "F",
          earnedWeight: 0,
          availableWeight: 10,
          skippedCount: 0,
        },
        groups: [
          {
            findings: [
              {
                checkId: "tls-mta-sts",
                category: "tls",
                severity: "warn",
                status: "fail",
                title: "MTA-STS record and policy",
                observed: null,
                expected: "Valid MTA-STS policy",
                detail: null,
                remediation: "Review the policy.",
                catalogueAnchor: "check-catalogue-tls-mta-sts",
              },
            ],
          },
        ],
        catalogue: [],
      },
      selectorHealth: { policyDomain, catalogueCoverage: {}, selectors: [] },
      complianceTrend: { policyDomain, rangeDays: 30, coverage: {}, points: [] },
    },
    "/api/v1/tls-policy-effectiveness": {
      policyDomain,
      evidenceAvailability: "available",
      servedPolicies: [{ ...policy, policyId: policy.id }],
      periods: [],
      failures: [],
      failureSummary: { policyAttributable: 0, deliveryPath: 0, unrelatedPolicy: 0, unknown: 0 },
      testingToEnforce: { state: "ready-to-enforce", policyId: policy.id, reasons: [] },
    },
  };
  /** @type {string[]} */
  const writes = [];
  await page.route("**/api/**", (route) => {
    const method = route.request().method();
    if (method !== "GET") {
      writes.push(method);
      return route.abort();
    }
    const data = responses[new URL(route.request().url()).pathname];
    return route.fulfill({ status: data === undefined ? 404 : 200, json: { status: "ok", data } });
  });

  await page.goto(`/assessments?policyDomain=${policyDomain}`);
  const finding = page.getByRole("article", { name: "Fail, MTA-STS record and policy" });
  await expect(finding).toBeVisible();
  const policyLink = finding.getByRole("link", { name: "Review MTA-STS in Records" });
  await expect(policyLink).toHaveAttribute("href", records);
  await policyLink.click();
  await expect(
    page.getByRole("heading", { name: `DNS records for ${policyDomain}` }),
  ).toBeVisible();
  await page.getByRole("link", { name: "MTA-STS effectiveness", exact: true }).click();

  const readiness = page.getByRole("region", { name: "Testing to enforce evidence" });
  await expect(readiness.getByRole("heading", { name: "Ready to enforce" })).toBeVisible();
  await expect(readiness.getByRole("button")).toHaveCount(0);
  await readiness.getByRole("link", { name: "Review promotion in Records" }).click();
  await expect(page.getByRole("button", { name: "Promote to enforce", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  const confirmation = page.getByRole("alertdialog", { name: "Confirm promotion" });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(confirmation).toBeHidden();
  expect(writes).toEqual([]);
});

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

/** @typedef {import("@playwright/test").Page} Mss0437Page */
/** @typedef {import("@playwright/test").Request} Mss0437Request */
/** @typedef {import("@playwright/test").Response} Mss0437Response */
/** @typedef {import("@playwright/test").Locator} Mss0437Locator */
/** @typedef {"reports-initial" | "reports-reload" | "rollout" | "domains-390" | "domains-1280" | "domains-1920"} Mss0437Phase */
/** @typedef {"aborted" | "timeout" | "network" | "other"} Mss0437FailureKind */
/** @typedef {"pending" | "response" | "finished" | "request-failed"} Mss0437Outcome */
/** @typedef {"pending" | "json" | "non-json"} Mss0437BodyState */
/** @typedef {"ok" | "other" | "missing"} Mss0437EnvelopeStatus */
/** @typedef {"domains" | "reports" | "rollout" | "none"} Mss0437Surface */
/**
 * @typedef {object} Mss0437ObservedRequest
 * @property {number} sequence
 * @property {"GET"} method
 * @property {string} pathname
 * @property {Mss0437Phase} phase
 * @property {Mss0437Outcome} outcome
 * @property {number | null} status
 * @property {number} startedAt
 * @property {number | null} settledAt
 * @property {Mss0437FailureKind} [failureKind]
 * @property {Mss0437BodyState} [bodyState]
 * @property {Mss0437EnvelopeStatus} [envelopeStatus]
 * @property {boolean} [arrayValid]
 * @property {number | null} [arrayLength]
 * @property {number} [reportsLength]
 */
/** @typedef {Omit<Mss0437ObservedRequest, "startedAt" | "settledAt"> & { elapsedMs: number }} Mss0437SerializedRequest */
/** @typedef {Record<string, number | boolean | null>} Mss0437UiBranches */
/**
 * @typedef {object} Mss0437Snapshot
 * @property {"mss0437-checkpoint"} event
 * @property {string} checkpoint
 * @property {number} capturedRequests
 * @property {number} droppedRequests
 * @property {Mss0437UiBranches} ui
 * @property {Mss0437SerializedRequest[]} requests
 */
/** @typedef {ReturnType<typeof createMss0437Observer>} Mss0437Observer */
/** @typedef {import("@playwright/test").PlaywrightTestArgs & import("@playwright/test").PlaywrightTestOptions} Mss0437BaseTestArgs */
/** @typedef {import("@playwright/test").PlaywrightWorkerArgs & import("@playwright/test").PlaywrightWorkerOptions} Mss0437BaseWorkerArgs */

/** @type {ReadonlySet<string>} */
const MSS0437_OBSERVED_PATHS = new Set([
  "/api/v1/domains",
  "/api/v1/rollout",
  "/api/v1/report-surface",
]);
/** @type {ReadonlySet<Mss0437Phase>} */
const MSS0437_OBSERVATION_PHASES = new Set([
  "reports-initial",
  "reports-reload",
  "rollout",
  "domains-390",
  "domains-1280",
  "domains-1920",
]);
const MSS0437_MAX_REQUESTS = 32;
const MSS0437_REPORT_TEST_NAME =
  "an operator reaches real report results by choosing a monitored domain";
const MSS0437_ROLLOUT_TEST_NAME =
  "an explanation is reachable by keyboard on every view that carries one";
const MSS0437_DOMAIN_TEST_NAME = "domain health state is calm, bounded, named and actionable";

/**
 * @template T
 * @param {Mss0437Page} page
 * @param {Mss0437Phase | null} initialPhase
 * @param {(observer: Mss0437Observer) => Promise<T>} run
 * @returns {Promise<T>}
 */
async function withMss0437Observations(page, initialPhase, run) {
  const observer = createMss0437Observer(page, initialPhase);
  try {
    return await run(observer);
  } finally {
    observer.detach();
  }
}

/**
 * @param {Mss0437Page} page
 * @param {Mss0437Phase | null} initialPhase
 */
function createMss0437Observer(page, initialPhase) {
  let phase = initialPhase;
  let nextSequence = 0;
  let droppedRequests = 0;
  /** @type {Mss0437ObservedRequest[]} */
  const requests = [];
  /** @type {WeakMap<Mss0437Request, Mss0437ObservedRequest>} */
  const requestRecords = new WeakMap();
  /** @type {Set<Promise<void>>} */
  const pendingBodies = new Set();

  /**
   * @param {Mss0437ObservedRequest} record
   * @param {number} [now]
   */
  function elapsedMs(record, now = globalThis.performance.now()) {
    const end = record.settledAt ?? now;
    return Math.max(0, Math.round(end - record.startedAt));
  }

  /**
   * @param {Mss0437ObservedRequest} record
   * @returns {Mss0437SerializedRequest}
   */
  function serialize(record) {
    /** @type {Mss0437SerializedRequest} */
    const safe = {
      sequence: record.sequence,
      method: record.method,
      pathname: record.pathname,
      phase: record.phase,
      outcome: record.outcome,
      status: record.status,
      elapsedMs: elapsedMs(record),
    };
    if (record.failureKind !== undefined) safe.failureKind = record.failureKind;
    if (record.bodyState !== undefined) safe.bodyState = record.bodyState;
    if (record.envelopeStatus !== undefined) safe.envelopeStatus = record.envelopeStatus;
    if (record.arrayValid !== undefined) safe.arrayValid = record.arrayValid;
    if (record.arrayLength !== undefined && record.arrayLength !== null)
      safe.arrayLength = record.arrayLength;
    if (record.reportsLength !== undefined) safe.reportsLength = record.reportsLength;
    return safe;
  }

  /** @param {Mss0437Request} request */
  function matchingPath(request) {
    if (request.method() !== "GET") return null;
    try {
      const pathname = new URL(request.url()).pathname;
      return MSS0437_OBSERVED_PATHS.has(pathname) ? pathname : null;
    } catch {
      return null;
    }
  }

  /** @param {Mss0437Request} request */
  function onRequest(request) {
    const pathname = matchingPath(request);
    if (pathname === null || phase === null) return;
    nextSequence += 1;
    if (requests.length >= MSS0437_MAX_REQUESTS) {
      droppedRequests += 1;
      return;
    }
    const requestPhase = phase;
    if (requestPhase === null) return;
    /** @type {Mss0437ObservedRequest} */
    const record = {
      sequence: nextSequence,
      method: "GET",
      pathname,
      phase: requestPhase,
      outcome: "pending",
      status: null,
      startedAt: globalThis.performance.now(),
      settledAt: null,
    };
    requests.push(record);
    requestRecords.set(request, record);
  }

  /** @param {Mss0437Response} response */
  function onResponse(response) {
    const record = requestRecords.get(response.request());
    if (record === undefined) return;
    record.outcome = "response";
    record.status = response.status();
    if (record.status < 200 || record.status >= 300) return;

    if (record.pathname !== "/api/v1/report-surface") record.bodyState = "pending";
    const task = (async () => {
      try {
        const body = await response.json();
        if (record.pathname === "/api/v1/report-surface") {
          if (Array.isArray(body?.data?.reports)) {
            record.reportsLength = body.data.reports.length;
          }
          return;
        }

        record.bodyState = "json";
        record.envelopeStatus =
          body?.status === "ok" ? "ok" : typeof body?.status === "string" ? "other" : "missing";
        const collection =
          record.pathname === "/api/v1/domains" ? body?.data?.domains : body?.data?.assessments;
        record.arrayValid = Array.isArray(collection);
        record.arrayLength = Array.isArray(collection) ? collection.length : null;
      } catch {
        if (record.pathname !== "/api/v1/report-surface") record.bodyState = "non-json";
      }
    })();
    pendingBodies.add(task);
    task.then(
      () => pendingBodies.delete(task),
      () => pendingBodies.delete(task),
    );
  }

  /** @param {Mss0437Request} request */
  function onRequestFinished(request) {
    const record = requestRecords.get(request);
    if (record === undefined) return;
    record.outcome = "finished";
    record.settledAt = globalThis.performance.now();
  }

  /** @param {string | undefined} errorText @returns {Mss0437FailureKind} */
  function failureKind(errorText) {
    const normalized = typeof errorText === "string" ? errorText.toLowerCase() : "";
    if (normalized.includes("abort")) return "aborted";
    if (normalized.includes("timeout") || normalized.includes("timed out")) return "timeout";
    return normalized.length > 0 ? "network" : "other";
  }

  /** @param {Mss0437Request} request */
  function onRequestFailed(request) {
    const record = requestRecords.get(request);
    if (record === undefined) return;
    let errorText;
    try {
      errorText = request.failure()?.errorText;
    } catch {
      errorText = undefined;
    }
    record.outcome = "request-failed";
    record.failureKind = failureKind(errorText);
    record.settledAt = globalThis.performance.now();
  }

  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfinished", onRequestFinished);
  page.on("requestfailed", onRequestFailed);

  /** @param {Mss0437Locator} scope */
  async function statusBranches(scope) {
    try {
      const statuses = scope.locator('[role="status"]');
      const count = await statuses.count();
      let loading = 0;
      let empty = 0;
      for (let index = 0; index < count; index += 1) {
        if ((await statuses.nth(index).getByRole("heading").count()) > 0) empty += 1;
        else loading += 1;
      }
      return { loading, empty };
    } catch {
      return { loading: null, empty: null };
    }
  }

  /** @param {Mss0437Surface} surface @returns {Promise<Mss0437UiBranches>} */
  async function uiBranches(surface) {
    try {
      if (surface === "domains") {
        const list = page.locator('[data-screen="domains"] [data-v2-list="domains"]');
        const [loading, error, empty, table] = await Promise.all([
          list.locator('[role="status"]').count(),
          list.locator('[role="alert"]').count(),
          list.locator('[aria-label="No monitored domains yet"]').count(),
          list.locator('[aria-label="Monitored domains table"]').count(),
        ]);
        return { loading, error, empty, table };
      }
      if (surface === "reports") {
        const main = page.locator("#main-content");
        const status = await statusBranches(main);
        const [error, selector] = await Promise.all([
          main.locator('[role="alert"]').count(),
          main.locator('[aria-label="Reports domain scope"] select[name="policyDomain"]').count(),
        ]);
        return { ...status, error, selector };
      }
      if (surface === "rollout") {
        const screen = page.locator('[data-screen="rollout"]');
        const status = await statusBranches(screen);
        const [error, details] = await Promise.all([
          screen.locator('[role="alert"]').count(),
          screen.locator("details").count(),
        ]);
        return {
          ...status,
          error,
          readyWithDetails:
            status.empty === null || error === null || details === null
              ? null
              : details > 0 && status.empty === 0 && error === 0,
        };
      }
      return {};
    } catch {
      return { unavailable: true };
    }
  }

  /**
   * @param {string} checkpoint
   * @param {Mss0437Surface} surface
   * @returns {Promise<Mss0437Snapshot>}
   */
  async function snapshot(checkpoint, surface) {
    try {
      const serializedRequests = requests.map(serialize);
      const ui = await uiBranches(surface);
      /** @type {Mss0437Snapshot} */
      const result = {
        event: "mss0437-checkpoint",
        checkpoint,
        capturedRequests: serializedRequests.length,
        droppedRequests,
        ui,
        requests: serializedRequests,
      };
      console.log(JSON.stringify(result));
      return result;
    } catch {
      /** @type {Mss0437Snapshot} */
      const result = {
        event: "mss0437-checkpoint",
        checkpoint,
        capturedRequests: 0,
        droppedRequests,
        ui: { unavailable: true },
        requests: [],
      };
      console.log(JSON.stringify(result));
      return result;
    }
  }

  /** @returns {Promise<void>} */
  async function waitForBodies() {
    while (pendingBodies.size > 0) {
      await Promise.allSettled([...pendingBodies]);
    }
  }

  return {
    /** @param {Mss0437Phase | null} nextPhase */
    setPhase(nextPhase) {
      if (nextPhase !== null && !MSS0437_OBSERVATION_PHASES.has(nextPhase)) {
        throw new Error("Unsupported MSS-0437 observation phase.");
      }
      phase = nextPhase;
    },
    /**
     * @template T
     * @param {string} checkpoint
     * @param {Mss0437Surface} surface
     * @param {() => Promise<T>} assertion
     * @returns {Promise<T>}
     */
    async assertion(checkpoint, surface, assertion) {
      try {
        return await assertion();
      } catch (error) {
        try {
          await snapshot(checkpoint, surface);
        } catch {
          // Diagnostics never replace the original assertion failure.
        }
        throw error;
      }
    },
    snapshot,
    waitForBodies,
    /** @returns {Mss0437SerializedRequest[]} */
    records() {
      return requests.map(serialize);
    },
    async complete() {
      try {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let bodyWaitTimer;
        try {
          await Promise.race([
            waitForBodies(),
            new Promise((resolve) => {
              bodyWaitTimer = setTimeout(resolve, 1_000);
            }),
          ]);
        } finally {
          if (bodyWaitTimer !== undefined) clearTimeout(bodyWaitTimer);
        }
        const groups = new Map();
        for (const record of requests) {
          let shape = "not-applicable";
          if (record.status !== null && record.status >= 200 && record.status < 300) {
            if (record.bodyState === "pending") shape = "body-pending";
            else if (record.bodyState === "non-json") shape = "non-json";
            else if (record.pathname === "/api/v1/report-surface") {
              shape =
                record.reportsLength === undefined
                  ? "reports-unobserved"
                  : record.reportsLength === 0
                    ? "reports-empty"
                    : "reports-nonempty";
            } else if (record.arrayValid !== true) shape = "array-invalid";
            else {
              shape = `${record.envelopeStatus}-array-${record.arrayLength === 0 ? "empty" : "nonempty"}`;
            }
          }
          const key = JSON.stringify([
            record.phase,
            record.pathname,
            record.outcome,
            record.status,
            record.failureKind ?? null,
            shape,
          ]);
          groups.set(key, (groups.get(key) ?? 0) + 1);
        }
        const groupedRequests = Array.from(groups, ([key, count]) => {
          const [phase, pathname, outcome, status, failureKind, shape] = JSON.parse(key);
          return { phase, pathname, outcome, status, failureKind, shape, count };
        });
        console.log(
          JSON.stringify({
            event: "mss0437-complete",
            capturedRequests: requests.length,
            droppedRequests,
            groups: groupedRequests,
          }),
        );
      } catch {
        // Diagnostics never change a passing test result.
      }
    },
    detach() {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfinished", onRequestFinished);
      page.off("requestfailed", onRequestFailed);
    },
  };
}

/**
 * @type {import("@playwright/test").Fixtures<
 *   { mss0437Observer: Mss0437Observer },
 *   {},
 *   Mss0437BaseTestArgs,
 *   Mss0437BaseWorkerArgs
 * >}
 */
const mss0437Fixtures = {
  mss0437Observer: async ({ page }, use, testInfo) => {
    const observer = createMss0437Observer(page, null);
    try {
      await use(observer);
      if (testInfo.status === testInfo.expectedStatus) await observer.complete();
    } finally {
      observer.detach();
    }
  },
};

const mss0437Test = test.extend(mss0437Fixtures);

test("MSS-0437 diagnostics distinguish synthetic browser request outcomes", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const origin = "http://127.0.0.1:49173";
  const redactionMarker = "redaction-sentinel.invalid";
  try {
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") {
        return route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>local</title>",
        });
      }
      if (url.pathname !== "/api/v1/domains") return route.abort();

      const scenario = url.searchParams.get("case");
      if (scenario === "failed") return route.abort();
      const nonempty = scenario === "nonempty";
      const non200 = scenario === "non200";
      const body = {
        status: non200 ? "error" : "ok",
        data: {
          domains: nonempty || non200 ? [{ domain: redactionMarker }] : [],
        },
      };
      return route.fulfill({
        status: non200 ? 503 : 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });

    await withMss0437Observations(page, "reports-initial", async (observer) => {
      await page.goto(origin);
      await page.evaluate(async () => {
        for (const scenario of ["nonempty", "non200", "failed", "empty"]) {
          try {
            const response = await fetch("/api/v1/domains?case=" + scenario);
            await response.text();
          } catch {
            // The failed-request case is expected and entirely local.
          }
        }
      });
      await observer.waitForBodies();
      const records = observer.records();
      expect(records).toHaveLength(4);
      expect(records[0]).toMatchObject({
        pathname: "/api/v1/domains",
        outcome: "finished",
        status: 200,
        envelopeStatus: "ok",
        arrayValid: true,
        arrayLength: 1,
      });
      expect(records[1]).toMatchObject({
        outcome: "finished",
        status: 503,
      });
      expect(records[1]?.arrayLength).toBeUndefined();
      expect(records[2]).toMatchObject({
        outcome: "request-failed",
        status: null,
      });
      expect(["aborted", "timeout", "network", "other"]).toContain(records[2]?.failureKind);
      expect(records[3]).toMatchObject({
        outcome: "finished",
        status: 200,
        envelopeStatus: "ok",
        arrayValid: true,
        arrayLength: 0,
      });

      const snapshot = await observer.snapshot("synthetic-outcomes", "none");
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain(origin);
      expect(serialized).not.toContain(redactionMarker);
      expect(serialized).not.toContain("?case=");
      expect(serialized).not.toContain("headers");
    });
  } finally {
    await context.close();
  }
});

test("mobile navigation closes when its visible backdrop is clicked", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const navigationTrigger = page.getByRole("button", { name: "Open navigation", exact: true });
  await expect(navigationTrigger).toBeVisible({ timeout: 30_000 });
  await navigationTrigger.click();

  const navigation = page.getByRole("complementary", {
    name: "Application navigation",
    exact: true,
  });
  const backdrop = page.locator(".sidebar-backdrop");
  await expect(navigation).toBeVisible();
  await expect(backdrop).toBeVisible();
  await expect(backdrop).toHaveCSS("display", "block");
  await expect(navigationTrigger).toHaveAttribute("aria-expanded", "true");

  await backdrop.click({ position: { x: 350, y: 400 } });
  await expect(navigation).toBeHidden();
  await expect(navigationTrigger).toHaveAttribute("aria-expanded", "false");
});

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

mss0437Test(MSS0437_REPORT_TEST_NAME, async ({ page, mss0437Observer }) => {
  mss0437Observer.setPhase("reports-initial");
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

  mss0437Observer.setPhase("reports-reload");
  await page.reload();
  await mss0437Observer.assertion("reports-picker-after-reload", "reports", async () => {
    await expect(picker.getByLabel("Domain scope")).toHaveValue(policyDomain);
  });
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
  await expect(
    page.locator("[data-sonner-toast]").filter({ hasText: "reports.json download started." }),
  ).toHaveText("reports.json download started.");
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

test("a person reads parsed DMARC records for the selected report", async ({ page }) => {
  for (const domain of await monitoredDomains(page)) {
    const query = new URLSearchParams({ policyDomain: domain, reportType: "dmarc-aggregate" });
    const surface = await page.request.get(`/api/v1/report-surface?${query}`);
    expect(surface.ok()).toBe(true);
    const report = (await surface.json()).data.reports.find(
      (/** @type {{ recordCount: number }} */ item) => item.recordCount > 0,
    );
    if (!report) continue;

    await page.goto(`/reports?${query}`);
    const row = page.locator(`[data-report-row="${report.id}"]`);
    await expect(row).toBeVisible();
    const recordsRequest = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/v1/reports/${report.id}/records`,
    );
    await row.getByRole("button", { name: "Receipt evidence", exact: true }).click();
    const response = await recordsRequest;
    expect(response.ok()).toBe(true);
    const { data } = await response.json();
    expect(data.availability).toBe("available");
    expect(data.rows.length).toBeGreaterThan(0);
    const table = page.getByRole("table", { name: "Parsed DMARC records" });
    await expect(table.getByRole("rowheader").first()).toHaveText(data.rows[0].sourceIp);
    return;
  }
  throw new Error(
    "No monitored domain has an aggregate report with records for deployed-person proof.",
  );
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
  /** @type {Map<string, number>} */
  const disposableReportIdsBySource = new Map();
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
    const expectedReportId = disposableReportIdsBySource.get(source);
    if (expectedReportId === undefined) {
      throw new Error(`Disposable failure report id is missing for ${source}.`);
    }
    const row = rowFor(source);
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: "Open failure report", exact: true }).click();
    const detail = page.locator("#failure-report-detail");
    await expect(detail).toBeFocused();
    await detail.getByRole("button", { name: "Delete failure report", exact: true }).click();
    const dialog = detail.getByRole("alertdialog");
    await expect(dialog.getByRole("button", { name: "Keep report", exact: true })).toBeFocused();
    await expect(dialog).toContainText("raw archived object");
    const expectedPath = `/api/v1/failure-reports/${String(expectedReportId)}`;
    /** @param {import("@playwright/test").Request} request */
    const isFailureReportDelete = (request) =>
      request.method() === "DELETE" &&
      /^\/api\/v1\/failure-reports\/\d+$/u.test(new URL(request.url()).pathname);
    /** @type {(outcome: { kind: "response", response: import("@playwright/test").Response } | { kind: "failure", failedRequest: import("@playwright/test").Request }) => void} */
    let settleDeletionOutcome;
    const deletionOutcome = new Promise((resolve) => {
      settleDeletionOutcome = resolve;
    });
    /** @param {import("@playwright/test").Response} response */
    const observeDeletionResponse = (response) => {
      if (!isFailureReportDelete(response.request())) return;
      stopObservingDeletionOutcome();
      settleDeletionOutcome({ kind: "response", response });
    };
    /** @param {import("@playwright/test").Request} failedRequest */
    const observeDeletionFailure = (failedRequest) => {
      if (!isFailureReportDelete(failedRequest)) return;
      stopObservingDeletionOutcome();
      settleDeletionOutcome({ kind: "failure", failedRequest });
    };
    function stopObservingDeletionOutcome() {
      page.off("response", observeDeletionResponse);
      page.off("requestfailed", observeDeletionFailure);
    }
    page.on("response", observeDeletionResponse);
    page.on("requestfailed", observeDeletionFailure);
    const deletionRequest = page.waitForRequest(isFailureReportDelete);
    const deleteStartedAt = performance.now();
    try {
      await dialog.getByRole("button", { name: "Permanently delete report", exact: true }).click();
      let request;
      try {
        request = await deletionRequest;
      } catch (error) {
        const elapsedMs = Math.round(performance.now() - deleteStartedAt);
        console.log(
          JSON.stringify({
            event: "failure-report-delete",
            method: "DELETE",
            pathname: expectedPath,
            outcome: "request-not-observed",
            elapsedMs,
          }),
        );
        throw new Error(
          `Permanent deletion did not issue DELETE ${expectedPath} after ${String(elapsedMs)}ms.`,
          { cause: error },
        );
      }
      const pathname = new URL(request.url()).pathname;
      const outcome = await deletionOutcome;
      const elapsedMs = Math.round(performance.now() - deleteStartedAt);
      if (outcome.kind === "failure") {
        const failure = outcome.failedRequest.failure()?.errorText ?? "unknown request failure";
        console.log(
          JSON.stringify({
            event: "failure-report-delete",
            method: request.method(),
            pathname,
            outcome: "request-failed",
            failure,
            elapsedMs,
          }),
        );
        throw new Error(
          `Permanent deletion request DELETE ${pathname} failed after ${String(elapsedMs)}ms: ${failure}`,
        );
      }
      const body = await outcome.response.json().catch(() => null);
      console.log(
        JSON.stringify({
          event: "failure-report-delete",
          method: request.method(),
          pathname,
          outcome: "response",
          status: outcome.response.status(),
          purgeReportId: body?.data?.purge?.reportId ?? null,
          elapsedMs,
        }),
      );
      expect(request.method(), "Permanent deletion must issue DELETE.").toBe("DELETE");
      expect(pathname, "Permanent deletion must target the exact disposable report.").toBe(
        expectedPath,
      );
      expect(outcome.response.status(), `DELETE ${pathname} must return HTTP 200.`).toBe(200);
      expect(body?.status, `DELETE ${pathname} must return an ok response.`).toBe("ok");
      expect(body?.data?.purge?.status, `DELETE ${pathname} must purge the report.`).toBe("purged");
      expect(
        body?.data?.purge?.reportId,
        `DELETE ${pathname} must confirm the exact purged report id.`,
      ).toBe(expectedReportId);
      expect(
        (await listFailureReportsThroughApi()).some((report) => report.id === expectedReportId),
        `The authenticated API must no longer list failure report ${String(expectedReportId)} after DELETE.`,
      ).toBe(false);
    } finally {
      stopObservingDeletionOutcome();
    }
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
      const reports = await listFailureReportsThroughApi();
      for (const [index, source] of sources.entries()) {
        const originalEnvelopeId = originalEnvelopeIds[index];
        const report = reports.find(
          (item) => item.sourceIp === source && item.originalEnvelopeId === originalEnvelopeId,
        );
        if (report === undefined) {
          throw new Error(`Disposable failure report id is unavailable for ${source}.`);
        }
        disposableReportIdsBySource.set(source, report.id);
      }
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
      await expect(
        purgeDialog.getByRole("button", { name: "Keep domain reports", exact: true }),
      ).toBeFocused();
      await expect(purgeDialog).toContainText("up to 16 failure reports");
      await purgeDialog.getByLabel(`Type ${policyDomain} to confirm`).fill(policyDomain);
      await purgeDialog
        .getByRole("button", { name: "Purge up to 16 failure reports", exact: true })
        .click();
      await expect(
        screen
          .getByRole("status")
          .filter({ hasText: "0 failure reports were permanently deleted" }),
      ).toContainText("0 failure reports were permanently deleted");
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
    "Received items with at least one stored report",
    "Active unresolved payloads",
    "Individual reports stored",
    "Resolved classification records",
  ];

  for (const metric of metrics) {
    const label = main.getByText(metric, { exact: true });
    await expect(label, `${metric} is missing`).toBeVisible();
    const card = label.locator("xpath=parent::*");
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
    "Looked like a report, but none was stored",
    "Past processing records for stored reports",
    "Explicit hardening rejection",
    "Attachment-free or non-report",
    "Opaque retry or unavailable",
  ]) {
    const card = retained
      .getByRole("heading", { name: category, exact: true })
      .locator("xpath=parent::section");
    await expect(card, `${category} is missing`).toBeVisible();
    await expect(card.locator("p"), `${category} has no measured count`).toHaveText(/^\d+$/u);
  }
});

mss0437Test(MSS0437_ROLLOUT_TEST_NAME, async ({ page, mss0437Observer }) => {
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
    if (surface.path === "/rollout") mss0437Observer.setPhase("rollout");
    await page.goto(surface.path);

    // Wait for this route's named screen before selecting its explanation. The
    // application shell survives navigation, so a page-wide locator can bind
    // to a disclosure from the previous route while the new one mounts lazily.
    const screen = page.locator(`[data-screen="${surface.screen}"]`);
    await expect(screen, `${surface.path} did not mount its screen`).toBeVisible({
      timeout: 30_000,
    });
    const details = screen.locator("details").first();
    if (surface.path === "/rollout") {
      await mss0437Observer.assertion("rollout-guidance-details", "rollout", async () => {
        await expect(details).toBeVisible({ timeout: 30_000 });
      });
    } else {
      await expect(details).toBeVisible({ timeout: 30_000 });
    }
    const summary = details.locator("> summary");
    await expect(details).not.toHaveAttribute("open", /.*/);

    // Keyboard, not hover: an operator using a keyboard or a screen reader must
    // be able to reach the explanation at the point of use.
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(details).toHaveAttribute("open", /.*/);
    const revealed = (await details.locator(":scope > :not(summary)").allTextContents()).join("");
    expect(revealed.trim().length).toBeGreaterThan(0);
    proven += 1;
    if (surface.path === "/rollout") mss0437Observer.setPhase(null);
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
    const tableRegion = page.locator(
      '[data-v2-list="domains"] [aria-label="Monitored domains table"]',
    );
    await expect(tableRegion).toBeVisible({ timeout: 30_000 });
    const rows = tableRegion.locator("tbody tr");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count()).toBeGreaterThan(0);
    const painted = await tableRegion.evaluate(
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

      const boxes = [
        ...document.querySelectorAll(
          '[data-v2-list="domains"] [aria-label="Monitored domains table"] *',
        ),
      ]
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

  const population = screen.locator('[aria-label="Pipeline totals"]');
  await expect(population).toBeVisible();
  const populatedValues = population.getByText(/^[\d,]+$/u);
  await expect(populatedValues.first()).toBeVisible();
  expect(
    await populatedValues.count(),
    "pipeline totals have no populated values",
  ).toBeGreaterThanOrEqual(5);

  const region = screen.locator('[data-point-of-use-explanation="pipeline-throughput-states"]');
  await expect(region).toBeVisible();
  const disclosure = region.locator("details#throughput-state-explanation");
  const summary = disclosure.locator("> summary");
  await expect(summary).toHaveAccessibleName("What each throughput state means");
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("open", /.*/);
  await expect(disclosure.locator("p")).toContainText(
    "the pipeline lacks enough evidence to decide",
  );
  await expect(disclosure.locator("p")).toContainText("never treated as a healthy result");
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
  const scheduleLabels = () =>
    rows.evaluateAll((nodes) =>
      nodes
        .map((node) => {
          const cells = [...node.querySelectorAll("th, td")].map((cell) =>
            (cell.textContent ?? "").trim(),
          );
          return cells.length === 3 ? `${cells[0]}, ${cells[1]}, ${cells[2]?.toLowerCase()}` : "";
        })
        .filter(Boolean)
        .toSorted(),
    );
  /** @param {string} cadence @param {"Enabled" | "Paused"} status */
  const rowFor = (cadence, status) =>
    rows
      .filter({
        has: page.getByRole("button", { name: "All monitored domains", exact: true }),
      })
      .filter({ hasText: cadence })
      .filter({ hasText: status });
  const baselineLabels = await scheduleLabels();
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
    const invalidDomain = form.getByRole("textbox", { name: "Monitored domain", exact: true });
    await expect(invalidDomain).toHaveAccessibleDescription("Enter a valid monitored domain.");
    await expect(invalidDomain).toBeFocused();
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

    const target = rowFor(`Every ${chosen.interval} days at ${chosen.time} UTC`, "Enabled");
    await expect(target).toHaveCount(1);
    const targetButton = target.getByRole("button", { name: "All monitored domains", exact: true });
    await targetButton.focus();
    await expect(targetButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(targetButton).toHaveAttribute("aria-pressed", "true");
    const selected = screen.getByRole("region", { name: "Selected schedule", exact: true });
    await expect(selected).toContainText(`every ${chosen.interval} days at ${chosen.time} UTC`);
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
    const paused = rowFor(`Every ${chosen.interval} days at ${chosen.time} UTC`, "Paused");
    await expect(paused).toHaveCount(1);
    const pausedButton = paused.getByRole("button", { name: "All monitored domains", exact: true });
    await pausedButton.focus();
    await expect(pausedButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(selected).toContainText(`every ${chosen.interval} days at ${chosen.time} UTC`);

    changed = patchFor(true);
    await screen.getByRole("button", { name: "Resume schedule" }).click();
    expect((await changed).status()).toBe(200);
    await expect(screen.getByText("Schedule resumed.", { exact: true })).toBeVisible();
    await expect(
      rowFor(`Every ${chosen.interval} days at ${chosen.time} UTC`, "Enabled"),
    ).toHaveCount(1);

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
    const removalDialog = screen.getByRole("alertdialog", { name: "Remove scheduled export?" });
    await screen.getByRole("button", { name: "Remove schedule" }).click();
    await expect(removalDialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await expect(removalDialog).toContainText(
      "Completed download files will no longer be available",
    );
    await removalDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(removalDialog).toHaveCount(0);
    await expect(screen.getByRole("button", { name: "Remove schedule" })).toBeFocused();
    expect(deleteRequests).toBe(0);
    await expect(
      rowFor(`Every ${chosen.interval} days at ${chosen.time} UTC`, "Enabled"),
    ).toHaveCount(1);

    const deletion = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`,
    );
    await screen.getByRole("button", { name: "Remove schedule" }).click();
    await removalDialog.getByRole("button", { name: "Remove schedule", exact: true }).click();
    const deletionResponse = await deletion;
    expect(deletionResponse.status()).toBe(200);
    expect((await deletionResponse.json())?.data?.scheduleId).toBe(scheduleId);
    removed = true;
    await expect(screen.getByText("Scheduled export removed.", { exact: true })).toBeVisible();
    expect(await scheduleLabels()).toEqual(baselineLabels);
    if (baselineWasEmpty) {
      await expect(screen.getByRole("heading", { name: "No scheduled exports" })).toBeVisible();
    } else {
      await expect(screen.getByRole("heading", { name: "No scheduled exports" })).toHaveCount(0);
    }
  } finally {
    if (createdId !== null && !removed) {
      await page.reload();
      const target = rows.filter({
        hasText: `Every ${chosen.interval} days at ${chosen.time} UTC`,
      });
      await expect(target).toHaveCount(1);
      await target.getByRole("button", { name: "All monitored domains", exact: true }).click();
      await screen.getByRole("button", { name: "Remove schedule" }).click();
      await screen
        .getByRole("alertdialog", { name: "Remove scheduled export?" })
        .getByRole("button", { name: "Remove schedule", exact: true })
        .click();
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
  const sourceRows = inventory.locator("tbody tr");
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
  await drilldown.getByRole("tab", { name: "Operator context", exact: true }).click();
  await expect(
    drilldown.getByRole("heading", { name: "Operator decision", exact: true }),
  ).toBeVisible();
  await expect(
    drilldown.getByRole("heading", { name: "Decision history", exact: true }),
  ).toBeVisible();
  await drilldown.getByRole("tab", { name: "Authentication", exact: true }).click();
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
    const tableRegion = screen.locator(
      '[data-v2-list="domains"] [aria-label="Monitored domains table"]',
    );
    await expect(tableRegion).toBeVisible({ timeout: 30_000 });
    const rows = tableRegion.locator("tbody tr");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), "domain population must be non-empty").toBeGreaterThan(0);
    return { row: rows.first(), tableRegion };
  };

  await page.goto("/domains");
  for (const width of [1280, 1440, 1920]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate((value) => localStorage.setItem("trustheader-theme", value), theme);
      const { row } = await mount();
      await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
      await row.getByText("Health details", { exact: true }).click();

      const health = row.getByRole("group", {
        name: "Domain health: Records could not be checked",
        exact: true,
      });
      const actions = row.locator("td").last();
      await expect(health).toHaveAccessibleName("Domain health: Records could not be checked");
      const healthFields = health.locator("[data-domain-health-field]");
      expect(await healthFields.count(), "health fields must render").toBeGreaterThan(0);
      for (let index = 0; index < (await healthFields.count()); index += 1) {
        await expect(healthFields.nth(index)).toHaveAttribute("aria-label", /\S/u);
        await expect(healthFields.nth(index)).not.toHaveAttribute("aria-labelledby", /.*/);
      }

      const actionControls = actions.locator("a, button");
      await expect(actionControls).toHaveCount(4);
      for (const name of ["Records", "Reports", "Assessments", "Verify"]) {
        await expect(actions.getByText(name, { exact: true })).toBeVisible();
      }
      const geometry = await row.evaluate((node) => {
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
        const cells = [...node.querySelectorAll(":scope > th, :scope > td")];
        const healthNode = node.querySelector("[data-domain-health-state]");
        const actionsNode = cells.at(-1);
        if (cells.length !== 5 || healthNode === null || actionsNode === undefined)
          throw new Error("the mounted domain table row is missing a required cell");
        const healthCell = healthNode.closest("td");
        if (healthCell === null) throw new Error("the health region escaped its table cell");
        const actionBoxes = [...actionsNode.querySelectorAll("a, button")].map(box);
        const fieldBoxes = [...healthNode.querySelectorAll("[data-domain-health-field]")].map(box);
        const region = document.querySelector(
          '[data-v2-list="domains"] [aria-label="Monitored domains table"]',
        );
        if (region === null)
          throw new Error("the bounded monitored-domain table region is missing");
        return {
          row: box(node),
          cells: cells.map(box),
          health: box(healthCell),
          actions: box(actionsNode),
          actionBoxes,
          fieldBoxes,
          table: box(region),
          tableOverflow: region.scrollWidth - region.clientWidth,
          pageOverflow:
            Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) -
            document.documentElement.clientWidth,
        };
      });
      expect(geometry.cells).toHaveLength(5);
      const healthCell = geometry.cells.at(3);
      const actionCell = geometry.cells.at(4);
      if (healthCell === undefined || actionCell === undefined)
        throw new Error("the domain table is missing its health or actions cell");
      expect(geometry.cells.every((cell) => cell.width > 0 && cell.height > 0)).toBe(true);
      expect(
        geometry.cells.every(
          (cell) => cell.left >= geometry.row.left - 1 && cell.right <= geometry.row.right + 1,
        ),
      ).toBe(true);
      expect(geometry.health.left).toBeGreaterThanOrEqual(healthCell.left - 1);
      expect(geometry.health.right).toBeLessThanOrEqual(healthCell.right + 1);
      expect(geometry.actions.left).toBeGreaterThanOrEqual(actionCell.left - 1);
      expect(geometry.actions.right).toBeLessThanOrEqual(actionCell.right + 1);
      expect(geometry.actionBoxes).toHaveLength(4);
      expect(
        geometry.actionBoxes.every(
          (box) =>
            box.width > 0 &&
            box.height > 0 &&
            box.left >= geometry.actions.left - 1 &&
            box.right <= geometry.actions.right + 1 &&
            box.top >= geometry.actions.top - 1 &&
            box.bottom <= geometry.actions.bottom + 1,
        ),
      ).toBe(true);
      expect(geometry.fieldBoxes.length, "health fields must be measurable").toBeGreaterThan(0);
      expect(
        geometry.fieldBoxes.every(
          (box) =>
            box.width > 0 &&
            box.height > 0 &&
            box.left >= geometry.health.left - 1 &&
            box.right <= geometry.health.right + 1,
        ),
      ).toBe(true);
      expect(geometry.table.left).toBeGreaterThanOrEqual(0);
      expect(geometry.table.right).toBeLessThanOrEqual(width + 1);
      expect(geometry.tableOverflow).toBeLessThanOrEqual(0);
      expect(geometry.pageOverflow).toBeLessThanOrEqual(0);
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

mss0437Test(MSS0437_DOMAIN_TEST_NAME, async ({ page, mss0437Observer }) => {
  test.setTimeout(90_000);
  expect(
    wave19Domain,
    "set WAVE19_DOMAIN to an authorised domain driven into a named state",
  ).toBeTruthy();
  expect(wave19State, "set WAVE19_DOMAIN_STATE to the domain's expected state").toBeTruthy();
  if (typeof wave19Domain !== "string" || typeof wave19State !== "string")
    throw new Error("Wave 19 domain-health proof variables are required.");
  expect(Object.hasOwn(wave19StateNames, wave19State), `unsupported state ${wave19State}`).toBe(
    true,
  );
  const stateName = wave19StateNames[wave19State];
  if (stateName === undefined) throw new Error(`unsupported state ${wave19State}`);

  /** @param {import("@playwright/test").Locator} scope */
  const rowFor = (scope) =>
    scope.locator("tbody tr").filter({
      has: page.getByRole("link", { name: wave19Domain, exact: true }),
    });
  for (const width of [390, 1280, 1920]) {
    mss0437Observer.setPhase(/** @type {Mss0437Phase} */ ("domains-" + String(width)));
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/domains");
    const route = page.locator('[data-v2-list="domains"]');
    await expect(route).toBeVisible({ timeout: 30_000 });
    const tableRegion = route.locator('[aria-label="Monitored domains table"]');
    await mss0437Observer.assertion("domains-table-region", "domains", async () => {
      await expect(tableRegion).toBeVisible();
    });
    const rows = tableRegion.locator("tbody tr");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), "domain population must be non-empty").toBeGreaterThan(0);
    const row = rowFor(tableRegion);
    await expect(row).toHaveCount(1);
    await row.getByText("Health details", { exact: true }).click();
    const health = row.getByRole("group", {
      name: `Domain health: ${stateName}`,
      exact: true,
    });
    await expect(health).toHaveAccessibleName(`Domain health: ${stateName}`);
    await expect(health).toHaveAttribute("data-domain-health-state", wave19State);
    const fields = health.locator("[data-domain-health-field]");
    expect(await fields.count(), "health field population must be non-empty").toBeGreaterThan(0);
    const stateField = health.locator('[data-domain-health-field="state"]');
    await expect(stateField).toHaveAccessibleName(`Health state: ${stateName}`);
    await expect(stateField).toContainText(stateName);
    expect(
      ((await health.locator('[aria-hidden="true"]').first().textContent()) ?? "").trim(),
    ).not.toBe("");
    const threshold = health.locator('[data-domain-health-field="threshold"]');
    await expect(threshold).toHaveAccessibleName("Staleness threshold: 36 hours");
    await expect(threshold).toContainText("Stale after 36 hours");
    await expect(health.locator('[data-domain-health-field="observation"]')).toHaveAccessibleName(
      /^Last DNS check: .+$/u,
    );
    const geometry = await row.evaluate((node) => {
      /** @param {Element} element */
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
      };
      const cells = [...node.querySelectorAll(":scope > th, :scope > td")];
      const healthNode = node.querySelector("[data-domain-health-state]");
      if (cells.length !== 5 || healthNode === null)
        throw new Error("The domain-health table row is incomplete.");
      const healthCell = healthNode.closest("td");
      if (healthCell === null) throw new Error("The domain-health region escaped its table cell.");
      const widths = [...healthNode.querySelectorAll("[data-domain-health-field]")].map(
        (field) => field.getBoundingClientRect().width,
      );
      return {
        row: box(node),
        cells: cells.map(box),
        health: box(healthCell),
        widths,
        pageOverflow:
          Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) -
          document.documentElement.clientWidth,
      };
    });
    expect(geometry.cells).toHaveLength(5);
    const healthCell = geometry.cells.at(3);
    if (healthCell === undefined) throw new Error("the domain table is missing its health cell");
    expect(geometry.health.width).toBeGreaterThan(0);
    expect(geometry.health.left).toBeGreaterThanOrEqual(healthCell.left - 0.5);
    expect(geometry.health.right).toBeLessThanOrEqual(healthCell.right + 0.5);
    expect(geometry.widths.length).toBeGreaterThan(0);
    expect(geometry.widths.every((value) => value > 0)).toBe(true);
    expect(geometry.pageOverflow).toBeLessThanOrEqual(0);
    const verify = row.getByRole("button", {
      name: `Verify DNS for ${wave19Domain}: ${stateName}`,
      exact: true,
    });
    await expect(verify).toHaveCount(wave19State === "healthy" ? 0 : 1);
  }

  mss0437Observer.setPhase("domains-1920");
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => localStorage.setItem("trustheader-theme", value), theme);
    await page.goto("/domains");
    const themedRow = rowFor(
      page.locator('[data-v2-list="domains"] [aria-label="Monitored domains table"]'),
    );
    await expect(themedRow).toHaveCount(1);
    await themedRow.getByText("Health details", { exact: true }).click();
    const health = themedRow.getByRole("group", {
      name: `Domain health: ${stateName}`,
      exact: true,
    });
    const stateField = health.locator('[data-domain-health-field="state"]');
    await expect(stateField).toBeVisible();
    await expect(stateField).toContainText(stateName);
    // The shared helper samples health descendants, including the visible state field above,
    // and retains the project-wide OKLCH conversion used for AA checks.
    const samples = await textContrast(health);
    expect(samples, `${theme} health state contrast samples`).not.toEqual([]);
    for (const sample of samples) {
      expect(
        sample.ratio,
        `${theme} health AA contrast: ${JSON.stringify(sample)}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }

  mss0437Observer.setPhase(null);
  await page.getByRole("link", { name: wave19Domain, exact: true }).first().click();
  const forceCheck = page.getByRole("button", {
    name: `Verify DNS now for ${wave19Domain}`,
    exact: true,
  });
  await expect(forceCheck).toBeVisible();
  const verification = page.locator("[data-domain-verification]");
  await expect(verification).toBeVisible();
  const previousVerificationName = await verification.textContent();
  expect(previousVerificationName, "the existing verification must name its checked time").toMatch(
    /^.+· checked .+$/u,
  );
  if (previousVerificationName === null)
    throw new Error("The existing verification must name its checked time.");
  await page.waitForTimeout(1_100);
  const verificationResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/domains/${encodeURIComponent(wave19Domain)}/verify`) &&
      response.request().method() === "POST",
  );
  await forceCheck.click();
  expect((await verificationResponse).status()).toBe(200);
  await expect(verification).not.toHaveText(previousVerificationName);
  await page.goto("/domains");
  const refreshedRow = rowFor(
    page.locator('[data-v2-list="domains"] [aria-label="Monitored domains table"]'),
  );
  await refreshedRow.getByText("Health details", { exact: true }).click();
  await expect(
    refreshedRow.getByRole("group", { name: `Domain health: ${stateName}`, exact: true }),
  ).toBeVisible();
});

test("console links and history preserve the document, scope and main focus", async ({ page }) => {
  await page.goto("/reports?policyDomain=example.invalid");
  const shell = page.getByRole("navigation", { name: "Primary navigation" });
  await shell.evaluate((element) => element.setAttribute("data-history-test", "original"));
  await shell.getByRole("link", { name: "Assessments", exact: true }).click();
  await expect(page).toHaveURL(/\/assessments\?policyDomain=example\.invalid$/);
  await expect(shell).toHaveAttribute("data-history-test", "original");
  await expect(page.getByRole("main")).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(/\/reports\?policyDomain=example\.invalid$/);
  await expect(shell.getByRole("link", { name: "Reports", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("main")).toBeFocused();
});
