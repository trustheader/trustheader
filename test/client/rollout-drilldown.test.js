import { expect as browserExpect, chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

const fixtureOrigin = "http://fixture.invalid";
const domainCount = 64;
const firstDomain = "domain-01.example.invalid";
const lastDomain = "domain-64.example.invalid";
const provider = "Example Dispatch";
const date = "2026-08-20T00:00:00.000Z";
const value = "v=DMARC1; p=quarantine; t=n";

function assessment(policyDomain, blocked) {
  const recordName = `_dmarc.${policyDomain}`;
  const blockers = blocked
    ? [
        {
          id: "source-entity-decision:catalogue:example-dispatch",
          kind: "source-entity-decision",
          severity: "warn",
          sourceEntityKey: "catalogue:example-dispatch",
          sourceEntityName: provider,
          sourceIp: null,
          sender: provider,
          messageCount: 2400,
          detail: "This source passed authentication but still needs a sender decision.",
          remediation: "Review this source entity once.",
          remediationHref: "/sources",
        },
      ]
    : [];
  return {
    policyDomain,
    currentStage: {
      kind: "monitoring",
      label: "Monitoring (p=none)",
      policy: "none",
      effectivePolicy: "none",
      mechanism: "none",
      pct: null,
      testing: null,
      observedAt: date,
      enteredAt: date,
      daysInStage: 42,
      isStalled: false,
    },
    observationWindow: {
      observedSince: date,
      observedUntil: date,
      observedDays: 42,
      minimumDays: 30,
      adequate: true,
      detail: "42 days of report evidence are available.",
    },
    nextStep: {
      kind: "advance-policy",
      fromPolicy: "none",
      targetPolicy: "quarantine",
      targetTesting: "n",
      recordName,
      recordValue: value,
      reason: "Quarantine is the next stricter policy.",
      prerequisites: ["Review the retained report evidence."],
    },
    nextAction: {
      kind: "publish-dns-record",
      mode: "dns",
      recordName,
      recordType: "TXT",
      recordValue: value,
      targetPolicy: "quarantine",
      blocked,
      blockedBy: blockers.map(({ id }) => id),
    },
    recommendation: blocked ? "hold" : "advance",
    recommendationDetail: blocked ? "Review the sender decision first." : "Ready to advance.",
    readiness: {
      state: blocked ? "not-ready" : "ready",
      suitableForEnforcement: !blocked,
      conservative: true,
      hasObservedSources: true,
      blockingSourceCount: blockers.length,
      basis: "Stored report evidence.",
      blockers,
    },
    blockers,
    senderRemediations: blocked
      ? Array.from({ length: 24 }, (_, i) => ({
          rank: null,
          blocking: false,
          sourceIp: `2001:db8::${(i + 1).toString(16)}`,
          sender: provider,
          messageCount: 100,
          blockerKinds: [],
          decision: "uncategorized",
          progress: "needs-review",
          availability: "unavailable",
          platform: { platformKey: "example-dispatch", platformName: provider, guidanceUrl: null },
          exactRecords: [],
          detail: "No authentication work is required.",
        }))
      : [],
    impacts: [],
    warnings: [],
  };
}

let browser;
let script;

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import AppShell from './src/client/app-shell.jsx';
        import { createElement } from 'react';
        createRoot(document.getElementById('root')).render(createElement(AppShell, {pathname: location.pathname, search: location.search}));
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

it("keeps 64 domain summaries small and opens just one domain without a second API request", async () => {
  const assessments = Array.from({ length: domainCount }, (_, i) =>
    assessment(`domain-${String(i + 1).padStart(2, "0")}.example.invalid`, i !== 0),
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const apiRequests = [];
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (value) => window.sessionStorage.setItem("clipboard", value) },
      });
    });
    await page.route(`${fixtureOrigin}/**`, (route) => {
      const request = route.request();
      const { pathname, search } = new URL(request.url());
      if (pathname === "/rollout") {
        return route.fulfill({
          contentType: "text/html",
          body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script defer src="/rollout-test.js"></script>',
        });
      }
      if (pathname === "/rollout-test.js") {
        return route.fulfill({ contentType: "text/javascript", body: script });
      }
      if (pathname === "/api/v1/overview" && request.method() === "GET") {
        return route.fulfill({ json: { status: "ok", data: {} } });
      }
      apiRequests.push(`${request.method()} ${pathname}${search}`);
      return pathname === "/api/v1/rollout" && search === "" && request.method() === "GET"
        ? route.fulfill({ json: { status: "ok", data: { assessments } } })
        : route.abort();
    });
    await page.goto(`${fixtureOrigin}/rollout`);
    const screen = page.locator('[data-screen="rollout"]');
    const summary = screen.getByRole("group", { name: "Domain rollout summaries" });
    await summary.getByRole("heading", { name: lastDomain, exact: true }).waitFor();
    expect(apiRequests).toEqual(["GET /api/v1/rollout"]);
    const sidebar = page.getByRole("navigation", { name: "Primary navigation" });
    const reports = sidebar.getByRole("link", { name: "Reports", exact: true });
    const remembered = () =>
      page.evaluate(() => localStorage.getItem("trustheader-policy-domain-scope"));
    expect(await screen.locator("*").count(), "only summary rows belong in the DOM").toBeLessThan(
      1600,
    );

    expect(await summary.getByRole("link").count()).toBe(domainCount);
    expect(await summary.getByRole("listitem").last().textContent()).toMatch(/Blockers:\s*1$/u);
    const first = summary.getByRole("link", { name: firstDomain, exact: true });
    expect(await first.getAttribute("href")).toBe(`/rollout?domain=${firstDomain}`);
    await first.click();
    await screen.getByRole("heading", { level: 1, name: firstDomain }).waitFor();
    expect(await summary.count()).toBe(0);
    expect(new URL(page.url()).search).toBe(`?domain=${firstDomain}`);

    const record = screen.getByRole("region", { name: "Next DNS record" });
    await record.waitFor();
    expect(await record.getByText(value, { exact: true }).isVisible()).toBe(true);
    expect(await record.getByText(`_dmarc.${firstDomain}`, { exact: true }).isVisible()).toBe(true);
    const recordBox = await record.boundingBox();
    expect(recordBox.y).toBeGreaterThanOrEqual(0);
    expect(recordBox.y + recordBox.height).toBeLessThan(844);
    const copyName = record.getByRole("button", {
      name: `Copy value for _dmarc.${firstDomain} DNS name`,
      exact: true,
    });
    await browserExpect(copyName).toHaveText("Copy value");
    await copyName.click();
    expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
      `_dmarc.${firstDomain}`,
    );
    await browserExpect(
      record.getByRole("button", {
        name: `Copied value for _dmarc.${firstDomain} DNS name`,
        exact: true,
      }),
    ).toHaveText("Copied");
    await browserExpect(page.getByRole("status")).toContainText(
      `Copied value for _dmarc.${firstDomain} DNS name.`,
    );
    const copyValue = record.getByRole("button", {
      name: `Copy value for _dmarc.${firstDomain} DNS value`,
      exact: true,
    });
    await browserExpect(copyValue).toHaveText("Copy value");
    await copyValue.click();
    expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(value);
    await browserExpect(
      record.getByRole("button", {
        name: `Copied value for _dmarc.${firstDomain} DNS value`,
        exact: true,
      }),
    ).toHaveText("Copied");
    const observation = screen.getByRole("heading", { name: "Observation window" });
    const blockers = screen.getByRole("heading", { name: "Blockers and prerequisites" });
    expect(recordBox.y).toBeLessThan((await observation.boundingBox()).y);
    expect(recordBox.y).toBeLessThan((await blockers.boundingBox()).y);
    expect(apiRequests).toEqual(["GET /api/v1/rollout"]);

    await browserExpect(reports).toHaveAttribute("href", `/reports?policyDomain=${firstDomain}`);
    expect(await remembered()).toBe(firstDomain);
    await sidebar.getByRole("link", { name: "Rollout & enforcement" }).click();
    expect(new URL(page.url()).search).toBe("");
    await summary.waitFor({ timeout: 3000 });
    expect(await summary.getByRole("link").count()).toBe(domainCount);
    await page.goBack();
    await screen.getByRole("heading", { level: 1, name: firstDomain }).waitFor();
    expect(apiRequests).toEqual(["GET /api/v1/rollout"]);

    await page.goBack();
    await summary.getByRole("link", { name: lastDomain, exact: true }).click();
    await screen.getByRole("heading", { level: 1, name: lastDomain }).waitFor();
    expect(await record.getByText("Wait before publishing", { exact: true }).isVisible()).toBe(
      true,
    );
    const source = screen.getByRole("region", { name: provider, exact: true });
    await source.waitFor();
    expect(await source.getByText("Decision needed", { exact: true }).isVisible()).toBe(true);
    expect(await source.locator('[data-slot="status-word"][data-status="fail"]').count()).toBe(0);
    expect(await screen.getByRole("heading", { name: provider, exact: true }).count()).toBe(1);
    await source.getByText("Review 24 addresses", { exact: true }).click();
    expect(await source.getByRole("link", { name: "Review source decision" }).count()).toBe(24);
    expect(apiRequests).toEqual(["GET /api/v1/rollout"]);

    await page.reload();
    await screen.getByRole("heading", { level: 1, name: lastDomain }).waitFor();
    await browserExpect(reports).toHaveAttribute("href", `/reports?policyDomain=${lastDomain}`);
    expect(await remembered()).toBe(lastDomain);
    expect(apiRequests).toEqual(["GET /api/v1/rollout", "GET /api/v1/rollout"]);
    await screen.getByRole("link", { name: "All rollout domains" }).click();
    await summary.getByRole("link", { name: firstDomain, exact: true }).waitFor();
    expect(apiRequests).toEqual(["GET /api/v1/rollout", "GET /api/v1/rollout"]);

    await page.goto(`${fixtureOrigin}/rollout?domain=removed.example.invalid`);
    await screen.getByRole("heading", { name: "Rollout assessment unavailable" }).waitFor();
    expect(await reports.getAttribute("href")).toBe(`/reports?policyDomain=${lastDomain}`);
    expect(await remembered()).toBe(lastDomain);
    expect(await record.count()).toBe(0);
    await screen.getByRole("link", { name: "All rollout domains" }).click();
    await summary.getByRole("link", { name: firstDomain, exact: true }).waitFor();
    expect(apiRequests).toEqual(Array.from({ length: 3 }, () => "GET /api/v1/rollout"));
  } finally {
    await page.close();
  }
}, 30_000);

it("copies sender remediation exact DNS records in Chromium while preserving source links", async () => {
  const senderAssessment = assessment(firstDomain, false);
  const dkimValue = "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA";
  const spfValue = "include:_spf.example.invalid";
  const withExactSender = {
    ...senderAssessment,
    recommendation: "hold",
    recommendationDetail: "Complete sender authentication before enforcing.",
    readiness: {
      ...senderAssessment.readiness,
      state: "not-ready",
      suitableForEnforcement: false,
      blockingSourceCount: 1,
    },
    blockers: [
      {
        id: "unauthenticated-sender:192.0.2.11",
        kind: "unauthenticated-sender",
        severity: "warn",
        sourceEntityKey: "catalogue:example-dispatch",
        sourceEntityName: provider,
        sourceIp: "192.0.2.11",
        sender: provider,
        messageCount: 700,
        detail: "This sender is not yet authenticated.",
        remediation: "Publish the exact SPF and DKIM records.",
        remediationHref: "/sources/192.0.2.11#platform-remediation",
      },
    ],
    senderRemediations: [
      {
        rank: 1,
        blocking: true,
        sourceIp: "192.0.2.11",
        sender: provider,
        messageCount: 700,
        blockerKinds: ["unauthenticated-sender"],
        decision: "authorized",
        progress: "in-progress",
        availability: "exact",
        platform: { platformKey: "example-dispatch", platformName: provider, guidanceUrl: null },
        exactRecords: [
          {
            kind: "spf-include",
            recordName: "@",
            recordType: "TXT",
            value: spfValue,
            instruction: `Add ${spfValue} to the existing SPF record.`,
            provenance: "versioned-platform-spf",
            observedAt: date,
          },
          {
            kind: "dkim-record",
            recordName: `s1._domainkey.${firstDomain}`,
            recordType: "TXT",
            value: dkimValue,
            instruction: "Publish the DKIM selector record.",
            provenance: "stored-dkim-snapshot",
            observedAt: date,
          },
        ],
        detail: "Exact remediation is available from stored evidence.",
      },
    ],
  };

  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const apiRequests = [];
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (value) => window.sessionStorage.setItem("clipboard", value) },
      });
    });
    await page.route(`${fixtureOrigin}/**`, (route) => {
      const request = route.request();
      const { pathname, search } = new URL(request.url());
      if (pathname === "/rollout") {
        return route.fulfill({
          contentType: "text/html",
          body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script defer src="/rollout-test.js"></script>',
        });
      }
      if (pathname === "/rollout-test.js") {
        return route.fulfill({ contentType: "text/javascript", body: script });
      }
      if (pathname === "/api/v1/overview" && request.method() === "GET") {
        return route.fulfill({ json: { status: "ok", data: {} } });
      }
      apiRequests.push(`${request.method()} ${pathname}${search}`);
      return pathname === "/api/v1/rollout" && search === "" && request.method() === "GET"
        ? route.fulfill({ json: { status: "ok", data: { assessments: [withExactSender] } } })
        : route.abort();
    });

    await page.goto(`${fixtureOrigin}/rollout?domain=${firstDomain}`);
    const screen = page.locator('[data-screen="rollout"]');
    const source = screen.getByRole("region", { name: provider, exact: true });
    await source.waitFor();
    await source.getByText("Review 1 address", { exact: true }).click();
    await browserExpect(
      source.getByRole("link", { name: "Review source decision" }),
    ).toHaveAttribute("href", "/sources/192.0.2.11#platform-remediation");

    const copySpfValue = source.getByRole("button", {
      name: "Copy value for @ DNS value (192.0.2.11)",
      exact: true,
    });
    await browserExpect(copySpfValue).toHaveText("Copy value");
    await copySpfValue.click();
    expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(spfValue);
    await browserExpect(page.getByRole("status")).toContainText(
      "Copied value for @ DNS value (192.0.2.11).",
    );

    const copyDkimName = source.getByRole("button", {
      name: `Copy value for s1._domainkey.${firstDomain} DNS name (192.0.2.11)`,
      exact: true,
    });
    await copyDkimName.click();
    expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
      `s1._domainkey.${firstDomain}`,
    );

    const copyDkimValue = source.getByRole("button", {
      name: `Copy value for s1._domainkey.${firstDomain} DNS value (192.0.2.11)`,
      exact: true,
    });
    await copyDkimValue.click();
    expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(dkimValue);
    await browserExpect(
      source.getByRole("button", {
        name: `Copied value for s1._domainkey.${firstDomain} DNS value (192.0.2.11)`,
        exact: true,
      }),
    ).toHaveText("Copied");
    expect(apiRequests).toEqual(["GET /api/v1/rollout"]);
  } finally {
    await page.close();
  }
}, 30_000);
