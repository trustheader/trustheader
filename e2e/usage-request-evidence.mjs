/** @typedef {import("@playwright/test").Page} UsageEvidencePage */
/** @typedef {import("@playwright/test").Locator} UsageEvidenceLocator */
/** @typedef {import("@playwright/test").Request} UsageEvidenceRequest */
/** @typedef {import("@playwright/test").Response} UsageEvidenceResponse */
/**
 * @typedef {{
 *   method: "GET",
 *   pathname: "/api/v1/usage",
 *   startedAtMs: number,
 *   outcome: "pending" | "response" | "request-failed",
 *   status: number | null,
 *   elapsedMs: number | null,
 *   responseElapsedMs: number | null,
 *   errorText: string | null,
 *   failureElapsedMs: number | null
 * }} UsageRequestRecord
 */
/** @typedef {{ record: UsageRequestRecord, startedAt: number }} ObservedUsageRequest */

const USAGE_PATH = "/api/v1/usage";
const USAGE_SCREEN = '[data-screen="usage"]';
const EVIDENCE_PREFIX = "MSS0437_USAGE_EVIDENCE ";

/**
 * @typedef {{ exists: boolean | null, loading: boolean | null, error: boolean | null, heading: boolean | null }} UsageScreenState
 */

/** @param {UsageEvidencePage} page */
export function createUsageRequestEvidence(page) {
  /** @type {ObservedUsageRequest[]} */
  const records = [];
  /** @type {WeakMap<UsageEvidenceRequest, ObservedUsageRequest>} */
  const requestRecords = new WeakMap();

  /** @param {number} startedAt @param {number} now */
  function elapsedMs(startedAt, now) {
    return Math.max(0, Math.round(now - startedAt));
  }

  /** @param {UsageEvidenceRequest} request */
  function onRequest(request) {
    if (request.method() !== "GET") return;

    let pathname;
    try {
      pathname = new URL(request.url()).pathname;
    } catch {
      return;
    }
    if (pathname !== USAGE_PATH) return;

    const startedAt = globalThis.performance.now();
    /** @type {UsageRequestRecord} */
    const record = {
      method: "GET",
      pathname: USAGE_PATH,
      startedAtMs: Math.round(startedAt),
      outcome: "pending",
      status: null,
      elapsedMs: null,
      responseElapsedMs: null,
      errorText: null,
      failureElapsedMs: null,
    };
    const observed = { record, startedAt };
    records.push(observed);
    requestRecords.set(request, observed);
  }

  /** @param {UsageEvidenceResponse} response */
  function onResponse(response) {
    const observed = requestRecords.get(response.request());
    if (observed === undefined) return;

    const elapsed = elapsedMs(observed.startedAt, globalThis.performance.now());
    observed.record.outcome = "response";
    observed.record.status = response.status();
    observed.record.elapsedMs = elapsed;
    observed.record.responseElapsedMs = elapsed;
  }

  /** @param {UsageEvidenceRequest} request */
  function onRequestFailed(request) {
    const observed = requestRecords.get(request);
    if (observed === undefined) return;

    let errorText = "other request failure";
    try {
      const browserText = request.failure()?.errorText ?? "";
      errorText = /\bnet::ERR_[A-Z0-9_]+\b/u.exec(browserText)?.[0] ?? errorText;
    } catch {
      // Browser details can contain a URL; keep only the diagnostic error code.
    }
    const elapsed = elapsedMs(observed.startedAt, globalThis.performance.now());
    observed.record.outcome = "request-failed";
    observed.record.errorText = errorText;
    observed.record.elapsedMs = elapsed;
    observed.record.failureElapsedMs = elapsed;
  }

  /** @param {UsageEvidenceLocator} locator @returns {Promise<boolean | null>} */
  async function present(locator) {
    try {
      return (await locator.count()) > 0;
    } catch {
      return null;
    }
  }

  /** @returns {Promise<UsageScreenState>} */
  async function screenState() {
    /** @type {UsageEvidenceLocator | undefined} */
    let screen;
    try {
      screen = page.locator(USAGE_SCREEN);
    } catch {
      return { exists: null, loading: null, error: null, heading: null };
    }

    const exists = await present(screen);
    if (exists !== true) {
      return {
        exists,
        loading: exists === false ? false : null,
        error: exists === false ? false : null,
        heading: exists === false ? false : null,
      };
    }

    const [loading, error, heading] = await Promise.all([
      present(screen.locator('[role="status"]')),
      present(screen.locator('[role="alert"]')),
      present(screen.locator("#usage-heading")),
    ]);
    return { exists, loading, error, heading };
  }

  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);

  return {
    /** @returns {Promise<void>} */
    async capture() {
      const now = globalThis.performance.now();
      const payload = {
        event: "mss0437-usage-request-evidence",
        screen: await screenState(),
        requests: records.map(({ record, startedAt }) => {
          return {
            ...record,
            elapsedMs: record.elapsedMs ?? elapsedMs(startedAt, now),
          };
        }),
      };

      try {
        console.log(`${EVIDENCE_PREFIX}${JSON.stringify(payload)}`);
      } catch {
        // Diagnostics must never replace the browser assertion result.
      }
    },
    detach() {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
    },
  };
}
