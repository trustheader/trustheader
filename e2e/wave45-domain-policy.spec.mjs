import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedV2 = expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", { width: number, height: number }])[]} */
const appearances = [
  ["light", { width: 1440, height: 900 }],
  ["dark", { width: 1440, height: 900 }],
  ["light", { width: 390, height: 844 }],
  ["dark", { width: 390, height: 844 }],
];

for (const [theme, viewport] of appearances) {
  test(
    "Domain policy read-only views in " + theme + " at " + viewport.width + "px",
    async ({ page }) => {
      const domain = await firstDomain(page);
      /** @type {string[]} */
      const mutations = [];
      await page.route(
        "**/api/v1/**",
        async (/** @type {import("@playwright/test").Route} */ route) => {
          if (route.request().method() !== "GET") {
            mutations.push(
              route.request().method() + " " + new URL(route.request().url()).pathname,
            );
            await route.abort();
            return;
          }
          await route.continue();
        },
      );
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);

      let focusChecks = await verifyBimi(page, domain);
      // This is a presentational empty state, not a claim about hosted SPF configuration in DNS.
      focusChecks += await verifySpf(page, domain);
      focusChecks += await verifyDependencies(page, domain);
      focusChecks += await verifyProbe(page, domain);

      expect(
        mutations,
        "Read-only proof must not issue or revoke a probe, upload an asset, or apply DNS.",
      ).toEqual([]);
      expect(
        focusChecks,
        "At least one visible policy-page control needs focus proof.",
      ).toBeGreaterThan(0);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    },
  );
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifyBimi(page, domain) {
  const path = "/api/v1/domains/" + encodeURIComponent(domain);
  const hosted = path + "/hosted-bimi";
  const reporting = path + "/bimi-reporting";
  await read200(page, hosted);
  const body = await read200(page, reporting);
  if (!isRecord(body) || !isRecord(body.data)) {
    throw new Error("BIMI reporting must return a JSON object with data.");
  }
  const state = body.data.state;
  expect(["absent", "available", "malformed"]).toContain(state);
  await visit(page, domain, "bimi", [hosted, reporting]);
  const surface = await surfaceFor(page, "bimi");
  await expect(surface.getByRole("heading", { name: "Hosted BIMI for " + domain })).toBeVisible();
  if (state === "absent") {
    await expect(
      surface.getByRole("heading", { name: "No BIMI reporting evidence" }),
    ).toBeVisible();
  } else {
    await expect(
      surface.getByText(
        state === "available" ? "Available report evidence" : "Malformed report evidence",
      ),
    ).toBeVisible();
  }
  return present(surface);
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifySpf(page, domain) {
  await visit(page, domain, "hosted-spf", [
    `/api/v1/domains/${encodeURIComponent(domain)}/hosted-spf`,
  ]);
  const surface = await surfaceFor(page, "hosted-spf");
  await expect(
    surface.getByRole("heading", { name: "Hosted SPF is not configured" }),
  ).toBeVisible();
  await expect(surface).toContainText("No hosted target is active for " + domain + ".");
  return present(surface);
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifyDependencies(page, domain) {
  const path = "/api/v1/dependencies?policyDomain=" + encodeURIComponent(domain);
  const body = await read200(page, path);
  const items =
    isRecord(body) &&
    isRecord(body.data) &&
    body.data.policyDomain === domain &&
    Array.isArray(body.data.dependencies)
      ? body.data.dependencies
      : null;
  expect(items, "Dependencies needs a tenant-scoped ready or true-empty response.").not.toBeNull();
  if (items === null) throw new Error("Dependencies response was invalid.");
  await visit(page, domain, "dependencies", [path]);
  const surface = await surfaceFor(page, "dependencies");
  if (items.length === 0) {
    await expect(surface.getByRole("heading", { name: "No dependencies observed" })).toBeVisible();
  } else {
    await expect(surface.getByText("Last checked", { exact: false }).first()).toBeVisible();
  }
  return present(surface);
}

/** @param {import("@playwright/test").Page} page @param {string} domain */
async function verifyProbe(page, domain) {
  const path = "/api/v1/domains/" + encodeURIComponent(domain) + "/probe";
  const body = await read200(page, path);
  const probe = probePresentation(body);
  await visit(page, domain, "probe", [path]);
  const surface = await surfaceFor(page, "probe");
  if (probe.kind === "unavailable") {
    await expect(surface.getByRole("heading", { name: "Probe is unavailable" })).toBeVisible();
  } else {
    await expect(surface.getByRole("heading", { name: "Probe address" })).toBeVisible();
    await expect(
      surface.getByRole("heading", {
        name: probe.results.length === 0 ? "No probe results" : "Latest results",
      }),
    ).toBeVisible();
  }
  return present(surface);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} domain
 * @param {string} section
 * @param {readonly string[]} sectionPaths
 */
async function visit(page, domain, section, sectionPaths) {
  const domainPath = `/domains/${encodeURIComponent(domain)}`;
  const route = `${domainPath}/${section}`;
  const expectedPaths = [
    `/api/v1${domainPath}`,
    `/api/v1/assessments?policyDomain=${encodeURIComponent(domain)}&limit=1`,
    ...sectionPaths,
  ];
  /** @type {string[]} */
  const requests = [];
  /** @type {{ path: string, status: number }[]} */
  const responses = [];
  /** @param {import("@playwright/test").Request} request */
  const onRequest = (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/api/v1/"))
      requests.push(url.pathname + url.search);
  };
  /** @param {import("@playwright/test").Response} response */
  const onResponse = (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname.startsWith("/api/v1/")) {
      responses.push({ path: url.pathname + url.search, status: response.status() });
    }
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  try {
    const navigation = await page.goto(route, { waitUntil: "domcontentloaded" });
    expect(navigation?.ok()).toBe(true);
    await expect.poll(() => sortedPaths(requests)).toEqual(sortedPaths(expectedPaths));
    await expect
      .poll(() => sortedResponses(responses))
      .toEqual(sortedResponses(expectedPaths.map((path) => ({ path, status: 200 }))));
  } finally {
    page.off("request", onRequest);
    page.off("response", onResponse);
  }
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {"bimi" | "hosted-spf" | "dependencies" | "probe"} marker
 */
async function surfaceFor(page, marker) {
  const screen = page.locator("[data-screen='domain-" + marker + "']");
  await expect(screen).toBeVisible({ timeout: 30_000 });
  const v2 = page.locator("[data-v2-list='" + marker + "']");
  if (expectedV2) {
    await expect(v2).toHaveCount(1);
    return v2;
  }
  await expect(v2).toHaveCount(0);
  return screen;
}

/** @param {import("@playwright/test").Page} page @param {string} path */
async function read200(page, path) {
  const response = await page.request.get(path, {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.status(), "GET " + path + " must return 200").toBe(200);
  return response.json();
}

/** @param {import("@playwright/test").Page} page */
async function firstDomain(page) {
  const body = await read200(page, "/api/v1/domains");
  const items =
    isRecord(body) && isRecord(body.data) && Array.isArray(body.data.domains)
      ? body.data.domains
      : [];
  const item = items.find(
    (candidate) =>
      isRecord(candidate) && typeof candidate.domain === "string" && candidate.domain !== "",
  );
  if (!isRecord(item) || typeof item.domain !== "string")
    throw new Error("A populated monitored domain is required.");
  return item.domain;
}

/**
 * The API route scopes the query from the path and returns `address` plus `results`; it does not
 * echo the domain in its success payload. A 200 response with a non-ready body must render the
 * written unavailable state rather than being misrepresented as a true empty result.
 * @param {unknown} body
 * @returns {{ kind: "ready", results: unknown[] } | { kind: "unavailable" }}
 */
function probePresentation(body) {
  if (!isRecord(body) || body.status !== "ok" || !isRecord(body.data)) {
    return { kind: "unavailable" };
  }
  return Array.isArray(body.data.results)
    ? { kind: "ready", results: body.data.results }
    : { kind: "unavailable" };
}

/** @param {import("@playwright/test").Locator} surface */
async function present(surface) {
  const contrast = await textContrast(surface);
  expect(contrast, "A policy page must contain visible readable text.").not.toEqual([]);
  for (const sample of contrast) {
    expect.soft(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
  }

  const geometry = await surface.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    parentWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
    scrollWidth: document.documentElement.scrollWidth,
    viewportWidth: innerWidth,
  }));
  expect(geometry.width).toBeLessThanOrEqual(geometry.parentWidth + 1);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewportWidth);

  const controls = surface.locator(
    "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), summary",
  );
  const count = Math.min(await controls.count(), 3);
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    await control.focus();
    await expect(control).toBeFocused();
    const focus = await focusAppearance(control);
    expect.soft(focus.visible, "Focused control must expose a visible indicator.").toBe(true);
    expect
      .soft(focus.contrast, "Focused control must meet WCAG non-text contrast.")
      .toBeGreaterThanOrEqual(3);
  }
  return count;
}

/** @param {readonly string[]} paths */
function sortedPaths(paths) {
  return [...paths].sort();
}

/** @param {readonly { path: string, status: number }[]} responses */
function sortedResponses(responses) {
  return [...responses].sort((first, second) => first.path.localeCompare(second.path));
}

function expectation() {
  const value = process.env.WAVE45_EXPECT_DOMAIN_POLICY_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_DOMAIN_POLICY_V2 must be 0 or 1 when supplied.");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
