import { readFileSync } from "node:fs";
import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  detail,
  detailApi,
  dmarcExpected,
  dmarcName,
  dmarcObserved,
  domain,
  domainApis,
  fixtureResponse,
  origin,
  recordsPath,
} from "../support/domain-detail-fixture.js";

let browser;
let script;

beforeAll(async () => {
  // Use the actual entry under development React so effect replay exercises the wire, not mocks.
  const result = await build({
    entryPoints: ["src/client/main.jsx"],
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
    loader: { ".css": "empty" },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

async function openFixture(run, mutation = (route) => route.abort()) {
  const page = await browser.newPage();
  const requests = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      requests.push(`${request.method()} ${url.pathname}${url.search}`);
      if (request.method() !== "GET") return mutation(route);
      return route.fulfill(fixtureResponse(`${url.pathname}${url.search}`));
    }
    if (url.pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: script });
    if (request.isNavigationRequest())
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><div id="root"></div><script src="/fixture.js"></script></html>',
      });
    return route.abort();
  });
  try {
    await run(page, requests);
  } finally {
    await page.close();
  }
}

async function serveEntry(page) {
  await page.route(`${origin}${recordsPath}`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: readFileSync("index.html", "utf8"),
    }),
  );
}

const navFor = (page) => page.getByRole("navigation", { name: "Domain sections", exact: true });
const liveStatus = (page) =>
  page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');

async function expectReportsScope(page) {
  const nav = page.getByRole("navigation", { name: "Primary navigation" });
  await browserExpect(nav.getByRole("link", { name: "Reports", exact: true })).toHaveAttribute(
    "href",
    `/reports?policyDomain=${domain}`,
  );
  expect(await page.evaluate(() => localStorage.getItem("trustheader-policy-domain-scope"))).toBe(
    domain,
  );
}

// Expected route inventory is independent of the production registry.
const sections = [
  ["", "Records"],
  ["/journey", "Setup journey"],
  ["/spf-activity", "SPF activity"],
  ["/dkim-keys", "DKIM keys"],
  ["/subdomains", "Subdomains"],
  ["/reporters", "Reporters"],
  ["/dependencies", "Dependencies"],
  ["/lockdown", "Non-sending lockdown"],
  ["/tls-policy", "MTA-STS effectiveness"],
  ["/lookalikes", "Lookalikes"],
  ["/bimi", "Hosted BIMI"],
  ["/managed-records", "Managed records and rollback"],
  ["/hosted-spf", "Hosted SPF"],
  ["/probe", "Authentication probe"],
  ["/exit", "Exit and portability"],
];

async function serveStoredMtasts(page, { discovery = "pending", mode = "testing" } = {}) {
  const maxAge = 86400;
  await page.route(`${origin}${domainApis.policy}`, (route) =>
    route.fulfill({
      json: {
        status: "ok",
        data: {
          domain,
          state: "prepared",
          discovery,
          policy: {
            id: "examplepolicy",
            revision: 1,
            mode,
            mx: [`mx.${domain}`],
            maxAge,
            body: `version: STSv1\nmode: ${mode}\nmx: mx.${domain}\nmax_age: ${maxAge}`,
            createdAt: "2026-11-30T12:00:00.000Z",
            publishedAt: discovery === "published" ? "2026-11-30T12:00:00.000Z" : null,
          },
        },
      },
    }),
  );
}

describe("domain detail in Chromium", () => {
  it("titles the dashboard entry before mount and follows two console routes after mount", async () => {
    await openFixture(async (page) => {
      await serveEntry(page);
      await page.goto(`${origin}${recordsPath}`);
      await browserExpect(page.locator("#root")).toBeEmpty();
      await browserExpect(page).toHaveTitle("TrustHeader");
      await page.addScriptTag({ content: script });
      await browserExpect(navFor(page)).toBeVisible();
      await browserExpect(page).toHaveTitle(`Records: ${domain} | TrustHeader`);
      await navFor(page).getByRole("link", { name: "Setup journey" }).click();
      await browserExpect(page).toHaveURL(`${origin}${recordsPath}/journey`);
      await browserExpect(page).toHaveTitle(`Setup journey: ${domain} | TrustHeader`);
      await browserExpect(page.locator("head title")).toHaveCount(1);
    });
  }, 30_000);

  it("titles the dashboard root fallback when the shell fails", async () => {
    await openFixture(async (page) => {
      await page.addInitScript(() => {
        const matchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query) => {
          if (query === "(min-width: 1024px)") throw new Error("Synthetic shell failure");
          return matchMedia(query);
        };
      });
      await serveEntry(page);
      await page.goto(`${origin}${recordsPath}`);
      await page.addScriptTag({ content: script });
      await browserExpect(
        page.getByRole("heading", { name: "Unable to open TrustHeader" }),
      ).toBeVisible();
      await browserExpect(page).toHaveTitle("Unable to open TrustHeader | TrustHeader");
      await browserExpect(page.locator("head title")).toHaveCount(1);
    });
  }, 30_000);
  it("keeps the DNS verification failure inline past the toast timeout", async () => {
    await openFixture(async (page) => {
      await page.route(`${origin}${detailApi}/verify`, (route) =>
        route.fulfill({
          status: 503,
          json: { status: "error", error: { message: "DNS is unavailable." } },
        }),
      );
      await page.goto(`${origin}${recordsPath}`);
      const verify = page.getByRole("button", { name: `Verify DNS now for ${domain}` });
      await browserExpect(verify).toBeEnabled();
      await page.clock.install();
      await verify.click();
      await browserExpect(verify).toBeEnabled();
      await page.clock.fastForward(5000);
      const error = page
        .getByRole("main")
        .getByRole("alert")
        .filter({ hasText: /DNS verification could not finish/u });
      await browserExpect(error).toHaveText(
        "DNS verification could not finish. DNS is unavailable.",
      );
      await browserExpect(
        page
          .locator("[data-sonner-toast]")
          .filter({ hasText: /DNS verification could not finish/u }),
      ).toHaveCount(0);
    });
  }, 30_000);

  it("keeps the clipboard failure beside Copy past the toast timeout and clears it on retry", async () => {
    await openFixture(async (page) => {
      await page.addInitScript(() => {
        let firstAttempt = true;
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async () => {
              if (firstAttempt) {
                firstAttempt = false;
                throw new Error("Clipboard is unavailable.");
              }
            },
          },
        });
      });
      await page.goto(`${origin}${recordsPath}`);
      const row = page
        .getByRole("table", { name: "Required DNS records" })
        .getByRole("row")
        .filter({ hasText: dmarcName });
      const name = `${dmarcName} (host name)`;
      const copy = row.getByRole("button", { name: `Copy value for ${name}`, exact: true });
      await browserExpect(copy).toBeVisible();
      await page.clock.install();
      await copy.click();
      await page.clock.fastForward(5000);
      const error = row.getByRole("alert");
      await browserExpect(error).toHaveText(
        "Could not copy the value. Select and copy it directly instead.",
      );
      await browserExpect(
        row.getByRole("button", { name: `Copy value for ${name}`, exact: true }),
      ).toBeFocused();
      await copy.click();
      await browserExpect(error).toHaveCount(0);
      await browserExpect(liveStatus(page)).toHaveText(`Copied value for ${name}.`);
    });
  }, 30_000);
  it("keeps the lockdown guide on failure and announces verification after a retry", async () => {
    await openFixture(async (page) => {
      const guide = {
        policyDomain: domain,
        eligible: true,
        publicationMode: "instructions-only",
        records: [
          {
            kind: "spf",
            name: domain,
            type: "TXT",
            value: "v=spf1 -all",
            instruction: "Authorise no sender.",
          },
        ],
        verification: null,
        rollback: [],
        alerting: { ruleType: "lockdown-drift", enabledByDefault: false },
      };
      let attempts = 0;
      let finishRetry;
      const retry = new Promise((resolve) => {
        finishRetry = resolve;
      });
      await page.route(`${origin}/api/v1/lockdown?policyDomain=${domain}`, (route) =>
        route.fulfill({ json: { status: "ok", data: guide } }),
      );
      await page.route(`${origin}/api/v1/lockdown/verify?policyDomain=${domain}`, async (route) => {
        expect(route.request().method()).toBe("POST");
        attempts += 1;
        if (attempts === 1) {
          return route.fulfill({
            status: 503,
            json: { error: { message: "DNS is unavailable." } },
          });
        }
        await retry;
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              ...guide,
              verification: {
                status: "locked",
                checkedAt: "2026-11-30T12:00:00.000Z",
                observedMessageCount: 0,
                records: [],
              },
            },
          },
        });
      });
      try {
        await page.goto(`${origin}${recordsPath}/lockdown`);
        const verification = page.getByRole("region", { name: "Lockdown verification" });
        const button = verification.getByRole("button", { name: "Verify lockdown now" });
        await button.click();
        await browserExpect(verification.getByRole("alert")).toHaveText(/DNS is unavailable/u);
        await browserExpect(
          page.getByRole("region", { name: "Generated lockdown records" }),
        ).toBeVisible();
        await browserExpect(liveStatus(page)).toBeEmpty();
        await button.click();
        await browserExpect(button).toBeDisabled();
        await browserExpect(verification.getByText(/DNS is unavailable/u)).toHaveCount(0);
        finishRetry();
        await browserExpect(verification.getByText("Locked down", { exact: true })).toBeVisible();
        await browserExpect(liveStatus(page)).toHaveText(
          "Lockdown verification complete. Locked down.",
        );
        await browserExpect(verification.getByRole("status")).toHaveCount(0);
      } finally {
        finishRetry();
      }
    });
  }, 30_000);
  it("announces console batch onboarding progress for each domain and names Close visibly", async () => {
    await openFixture(async (page) => {
      const arrivals = new Map();
      await page.route(`${origin}/api/v1/domains`, async (route) => {
        if (route.request().method() === "GET") {
          return route.fulfill({ json: { status: "ok", data: { domains: [] } } });
        }
        const { domain: added } = route.request().postDataJSON();
        await new Promise((resolve) => arrivals.set(added, resolve));
        return route.fulfill({ json: { status: "ok", data: { domain: { domain: added } } } });
      });
      await page.goto(`${origin}/domains/new`);
      await page.getByRole("button", { name: "Compare where report mail lands" }).click();
      const close = page.getByRole("button").filter({ hasText: /^Close$/u });
      await browserExpect(close).toHaveAccessibleName(/^Close\b/u);
      await close.click();
      await page.getByRole("button", { name: "Multiple domains" }).click();
      await page
        .getByRole("textbox", { name: "Monitored domains" })
        .fill("one.example.invalid\ntwo.example.invalid");
      await browserExpect(liveStatus(page)).toBeEmpty();
      await page.getByRole("button", { name: "Add domains" }).click();
      try {
        for (const [index, name] of ["one.example.invalid", "two.example.invalid"].entries()) {
          await browserExpect.poll(() => arrivals.has(name)).toBe(true);
          await browserExpect(liveStatus(page)).toHaveText(`Adding ${name} (${index + 1} of 2)…`);
          arrivals.get(name)();
        }
        await browserExpect(page.getByRole("heading", { name: "Domain outcomes" })).toBeVisible();
      } finally {
        for (const release of arrivals.values()) release();
      }
    });
  }, 30_000);

  it.each([
    { scenario: "stored in scope", state: "stored", parsedDomain: domain, mismatch: false },
    {
      scenario: "stored outside scope",
      state: "stored",
      parsedDomain: "other.example.invalid",
      mismatch: true,
    },
    {
      scenario: "duplicate outside scope",
      state: "duplicate",
      parsedDomain: "other.example.invalid",
      mismatch: true,
    },
  ])(
    "announces console report import ($scenario)",
    async (fixture) => {
      const { state, parsedDomain, mismatch } = fixture;
      await openFixture(async (page) => {
        const ok = (data) => ({ json: { status: "ok", data } });
        const objectKey = "raw/unknown/example.xml";
        let finishUpload;
        let finishParse;
        const upload = new Promise((resolve) => {
          finishUpload = resolve;
        });
        const parse = new Promise((resolve) => {
          finishParse = resolve;
        });
        await page.route(`${origin}/api/v1/domains`, (route) =>
          route.fulfill(ok({ domains: [detail] })),
        );
        await page.route(/\/api\/v1\/report-surface\?/u, (route) =>
          route.fulfill(
            ok({
              reports: [],
              triageItems: [],
              failureReports: [],
              failureReportPrivacy: {},
              sourceVolume: { rows: [] },
              alignment: { totalMessages: 0 },
            }),
          ),
        );
        await page.route(/\/api\/v1\/reports\/import\?/u, async (route) => {
          await upload;
          return route.fulfill(
            ok({
              import: {
                source: "operator-upload",
                objectKey,
                detectedFormat: "unknown",
                rawSize: 8,
                sha256: "a".repeat(64),
                queued: true,
                rejectedReason: null,
              },
            }),
          );
        });
        await page.route(/\/api\/v1\/reports\/import-status\?/u, async (route) => {
          await parse;
          return route.fulfill(
            ok({
              importStatus: {
                objectKey,
                state,
                triageItems:
                  state === "duplicate"
                    ? [
                        {
                          id: 2,
                          kind: "duplicate",
                          policyDomain: parsedDomain,
                          reportTypeHint: "dmarc-aggregate",
                          detectedReportType: "dmarc-aggregate",
                          errorCode: "duplicate",
                          errorDetail: "Identical report already stored.",
                          reprocessStatus: "resolved",
                        },
                      ]
                    : [],
                reports:
                  state === "stored"
                    ? [
                        {
                          id: 1,
                          reportType: "dmarc-aggregate",
                          policyDomain: parsedDomain,
                          reporterName: null,
                          receivedAt: "2026-11-30T12:00:00.000Z",
                          recordCount: 1,
                        },
                      ]
                    : [],
              },
            }),
          );
        });
        try {
          await page.goto(`${origin}/reports?policyDomain=${domain}`);
          const panel = page.getByRole("region", { name: "Import report files" });
          const input = panel.getByLabel("Select report files");
          await browserExpect(input).toBeEnabled();
          await browserExpect(liveStatus(page)).toBeEmpty();
          await input.setInputFiles({
            name: "report.xml",
            mimeType: "application/xml",
            buffer: Buffer.from("<report/>"),
          });
          await browserExpect(liveStatus(page)).toHaveText("Uploading files…");
          finishUpload();
          await browserExpect(liveStatus(page)).toHaveText("report.xml: Queued for parsing.");
          finishParse();
          if (mismatch) {
            await browserExpect(panel.getByText(/^Domain mismatch/u)).toBeVisible();
            await browserExpect(
              panel.getByRole("link", { name: `View reports for ${parsedDomain}` }),
            ).toBeVisible();
            const warning =
              state === "duplicate" ? "Domain mismatch (duplicate)." : "Domain mismatch.";
            await browserExpect(liveStatus(page)).toContainText(`report.xml: ${warning}`);
            await browserExpect(liveStatus(page)).toContainText(parsedDomain);
            await browserExpect(liveStatus(page)).toContainText(`selected domain ${domain}`);
            await browserExpect(page.getByRole("status").filter({ hasText: warning })).toHaveCount(
              1,
            );
            await browserExpect(panel.getByRole("alert")).toHaveCount(0);
          } else {
            await browserExpect(liveStatus(page)).toHaveText("report.xml: Parsed and stored.");
          }
          await browserExpect(panel.getByRole("status")).toHaveCount(0);
          await input.setInputFiles({
            name: "unsupported.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("example"),
          });
          await browserExpect(panel.getByRole("alert")).toContainText(
            "Choose a supported report file type.",
          );
        } finally {
          finishUpload();
          finishParse();
        }
      });
    },
    30_000,
  );
  it("announces console hosted SPF exit after preview, confirmation and copy", async () => {
    // Updated for trustheader/trustheader#53: publication requires preview + explicit confirmation,
    // and the configured view offers staged exit with portable record and cleanup date.
    await openFixture(async (page) => {
      const url = origin + detailApi + "/hosted-spf";
      let published = false;
      let exitStaged = false;
      const targetName = "h-0123456789abcdef01234567._spf.reports.example.invalid";
      const txtValue = "v=spf1 ip4:192.0.2.0/24 -all";
      const parentBefore = "v=spf1 include:provider.example.invalid -all";
      const parentAfter = `v=spf1 include:${targetName} -all`;
      const cleanupAfter = "2026-10-14T12:00:00.000Z";
      const proposalDigest = "a".repeat(64);
      const putPayloads = [];
      let deleteCount = 0;

      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (value) => window.sessionStorage.setItem("clipboard", value) },
        });
      });
      await page.route(url, async (route) => {
        const method = route.request().method();
        if (method === "PUT") {
          const payload = route.request().postDataJSON();
          putPayloads.push(payload);
          if (payload.preview === true) {
            return route.fulfill({
              json: {
                status: "ok",
                data: {
                  preview: {
                    policyDomain: domain,
                    targetName,
                    txtValue,
                    parentSpfBefore: parentBefore,
                    parentSpfAfter: parentAfter,
                    sourceCidrs: ["192.0.2.0/24"],
                    sourceCount: 1,
                    packedLength: txtValue.length,
                    ttl: 300,
                    lookupCountBefore: 0,
                    lookupCountAfter: 1,
                    voidLookupCount: 0,
                    currentTxtValue: null,
                    txtChanged: true,
                    proposalDigest,
                  },
                },
              },
            });
          }
          published = payload.automatic === true;
          return route.fulfill({ json: { status: "ok" } });
        }
        if (method === "DELETE") {
          deleteCount += 1;
          exitStaged = true;
          return route.fulfill({
            json: {
              status: "ok",
              data: { portableRecord: parentBefore, cleanupAfter },
            },
          });
        }
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              policyDomain: domain,
              targetName,
              status: published ? "active" : "pending",
              activeRevisionId: published ? "revision" : null,
              parentSpfAfter: published ? parentAfter : null,
              ...(exitStaged ? { stagedExit: { portableRecord: parentBefore, cleanupAfter } } : {}),
            },
          },
        });
      });
      await page.goto(origin + recordsPath + "/hosted-spf");
      const previewButton = page.getByRole("button", { name: "Preview automatic hosted target" });
      await browserExpect(previewButton).toBeVisible();
      await previewButton.click();

      const preview = page.locator('[data-hosted-spf-preview="ready"]');
      await browserExpect(preview).toBeVisible();
      await browserExpect(preview).toContainText(targetName);
      await browserExpect(preview).toContainText(txtValue);
      await browserExpect(preview).toContainText(parentBefore);
      await browserExpect(preview).toContainText(parentAfter);
      expect(putPayloads).toEqual([{ automatic: true, preview: true }]);

      await preview.getByRole("button", { name: "Cancel", exact: true }).click();
      await browserExpect(preview).toHaveCount(0);
      expect(putPayloads).toHaveLength(1);

      await previewButton.click();
      await browserExpect(preview).toBeVisible();
      await preview.getByRole("button", { name: "Confirm and publish hosted target" }).click();

      await browserExpect(page.locator('[data-screen="domain-hosted-spf"]')).toHaveAttribute(
        "data-hosted-spf-status",
        "active",
      );
      await browserExpect(previewButton).toHaveCount(0);
      expect(putPayloads).toHaveLength(3);
      expect(putPayloads[2]).toMatchObject({
        automatic: true,
        expectedProposalDigest: proposalDigest,
      });

      const copy = page.getByRole("button").filter({ hasText: /^Copy value$/u });
      await browserExpect(copy).toHaveAccessibleName(/^Copy value\b/u);
      const status = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await browserExpect(status).toBeEmpty();
      await copy.press("Enter");
      const copied = page.getByRole("button").filter({ hasText: /^Copied$/u });
      await browserExpect(copied).toHaveAccessibleName(/^Copied\b/u);
      await browserExpect(copied).toBeFocused();
      await browserExpect(status).toHaveText(/Copied.*Customer SPF after hosted include/u);
      expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(parentAfter);

      const stageExitButton = page.getByRole("button", { name: "Stage hosted SPF exit" });
      await browserExpect(stageExitButton).toBeVisible();
      await stageExitButton.press("Enter");
      const exitDialog = page.getByRole("alertdialog", { name: "Stage hosted SPF exit?" });
      const cancelExit = exitDialog.getByRole("button", { name: "Cancel", exact: true });
      await browserExpect(cancelExit).toBeFocused();
      await page.keyboard.press("Escape");
      await browserExpect(exitDialog).toHaveCount(0);
      await browserExpect(stageExitButton).toBeFocused();
      expect(deleteCount).toBe(0);

      await stageExitButton.click();
      await exitDialog.getByRole("button", { name: "Confirm staged exit" }).click();
      expect(deleteCount).toBe(1);
      const stagedSection = page.locator('[data-hosted-spf-exit="staged"]');
      await browserExpect(stagedSection).toBeVisible();
      await browserExpect(stagedSection).toContainText(parentBefore);
      await browserExpect(liveStatus(page)).toHaveText(/Hosted SPF exit staged/u);
      await browserExpect(
        stagedSection.locator("[data-hosted-spf-cleanup-after] time"),
      ).toHaveAttribute("datetime", cleanupAfter);
    });
  }, 30000);

  it("refuses stale hosted SPF confirmation on 409 and keeps staged exit dialog recoverable on 503", async () => {
    await openFixture(async (page) => {
      const url = origin + detailApi + "/hosted-spf";
      const targetName = "h-0123456789abcdef01234567._spf.reports.example.invalid";
      const txtValue = "v=spf1 ip4:8.8.8.0/24 -all";
      const parentBefore = "v=spf1 include:provider.example.invalid -all";
      const parentAfter = `v=spf1 include:${targetName} -all`;
      let state = "absent";

      await page.route(url, async (route) => {
        const method = route.request().method();
        if (method === "PUT") {
          const payload = route.request().postDataJSON();
          if (payload.preview === true) {
            return route.fulfill({
              json: {
                status: "ok",
                data: {
                  preview: {
                    policyDomain: domain,
                    targetName,
                    txtValue,
                    parentSpfBefore: parentBefore,
                    parentSpfAfter: parentAfter,
                    sourceCidrs: ["8.8.8.0/24"],
                    sourceCount: 1,
                    packedLength: txtValue.length,
                    ttl: 300,
                    lookupCountBefore: 0,
                    lookupCountAfter: 1,
                    voidLookupCount: 0,
                    currentTxtValue: null,
                    txtChanged: true,
                    proposalDigest: "b".repeat(64),
                  },
                },
              },
            });
          }
          return route.fulfill({
            status: 409,
            json: {
              status: "error",
              error: { code: "invalid-request", message: "Hosted SPF preview is out of date" },
            },
          });
        }
        if (method === "DELETE") {
          return route.fulfill({
            status: 503,
            json: {
              status: "error",
              error: { code: "internal-error", message: "Hosted SPF exit unavailable" },
            },
          });
        }
        if (state === "absent") {
          return route.fulfill({
            json: { status: "ok", data: { state: "absent", policyDomain: domain } },
          });
        }
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              policyDomain: domain,
              targetName,
              status: "active",
              activeRevisionId: "01J00000000000000000000000",
              txtValue,
              parentSpfAfter: parentAfter,
            },
          },
        });
      });

      await page.goto(origin + recordsPath + "/hosted-spf");
      await page.getByRole("button", { name: "Preview automatic hosted target" }).click();
      const preview = page.locator('[data-hosted-spf-preview="ready"]');
      await preview.getByRole("button", { name: "Confirm and publish hosted target" }).click();
      await browserExpect(preview.getByRole("alert")).toContainText("changed after this preview");
      await browserExpect(preview.getByRole("button", { name: "Refresh preview" })).toBeVisible();

      state = "active";
      await preview.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.reload();

      const stageExitButton = page.getByRole("button", { name: "Stage hosted SPF exit" });
      await stageExitButton.click();
      const exitDialog = page.getByRole("alertdialog", { name: "Stage hosted SPF exit?" });
      await exitDialog.getByRole("button", { name: "Confirm staged exit" }).click();
      await browserExpect(exitDialog.getByRole("alert")).toContainText(
        "Hosted SPF exit unavailable",
      );
      await exitDialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await browserExpect(exitDialog).toHaveCount(0);
      await browserExpect(stageExitButton).toBeFocused();
    });
  }, 30000);
  it("announces search counts in the same status region that was present before navigation", async () => {
    await openFixture(async (page) => {
      await page.route(`${origin}/api/v1/search?q=example`, (route) =>
        route.fulfill({
          json: {
            status: "ok",
            data: {
              query: "example",
              totalResults: 1,
              truncated: true,
              groups: [
                {
                  kind: "domains",
                  label: "Monitored domains",
                  results: [{ label: domain, href: recordsPath, detail: "Monitored domain" }],
                },
                { kind: "sources", label: "Source addresses", results: [] },
                { kind: "selectors", label: "DKIM selectors", results: [] },
                { kind: "reporters", label: "Reporters", results: [] },
                { kind: "reports", label: "Report IDs", results: [] },
              ],
            },
          },
        }),
      );
      await page.goto(`${origin}/search`);
      const query = page.getByRole("searchbox");
      await browserExpect(query).toBeVisible();
      const status = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await browserExpect(status).toBeEmpty();
      await status.evaluate((element) => element.setAttribute("data-before-search", "true"));
      await query.fill("example");
      await query.press("Enter");
      await browserExpect(page.getByRole("link", { name: domain, exact: true })).toBeVisible();
      await browserExpect(status).toHaveText(/1 search result\b.*limited/u);
      await browserExpect(status).toHaveAttribute("data-before-search", "true");
    });
  }, 30_000);

  it("reviews CT liveness and dismisses the selected issuance", async () => {
    const path = "/api/v1/domains/" + domain + "/lookalikes",
      id = "a".repeat(32);
    await openFixture(
      async (page, requests) => {
        await page.route(origin + path, (route) =>
          route.fulfill({
            json: {
              status: "ok",
              data: {
                findings: [{ id, candidate: "similar.invalid", mx: 1, a: 0, spf: null, dmarc: 1 }],
              },
            },
          }),
        );
        await page.goto(origin + recordsPath + "/lookalikes");
        await browserExpect(
          page.getByRole("heading", { level: 1, name: "Lookalike certificates" }),
        ).toBeVisible();
        await browserExpect(
          page.getByRole("heading", { level: 2, name: "similar.invalid" }),
        ).toBeVisible();
        await browserExpect(
          page.getByText(/MX present.*A absent.*SPF unknown.*DMARC present/),
        ).toBeVisible();
        await page.getByRole("button", { name: "Dismiss certificate for similar.invalid" }).click();
        await browserExpect(page.getByText("No open findings.")).toBeVisible();
        expect(requests).toContain("POST " + path + "/" + id + "/dismiss");
      },
      (route) => route.fulfill({ json: { status: "ok", data: { dismissed: true } } }),
    );
  }, 30000);
  it("loads Records without duplicate API requests", async () => {
    await openFixture(async (page, requests) => {
      await page.goto(`${origin}${recordsPath}`);
      await browserExpect(
        page.getByRole("heading", { name: `DNS records for ${domain}` }),
      ).toBeVisible();
      await browserExpect(page.getByText("Preview only", { exact: true })).toBeVisible();
      await browserExpect(
        page.getByRole("heading", { name: "Prepare an MTA-STS testing policy" }),
      ).toBeVisible();
      await browserExpect(page.locator("[data-sidebar-identity]")).toHaveText(
        "operator@example.invalid",
      );
      await browserExpect(page.locator("[data-sidebar-role]")).toHaveText("operator");
      const counts = Object.fromEntries(
        requests.map((request) => [request, requests.filter((item) => item === request).length]),
      );
      expect(Object.keys(counts).length).toBeGreaterThan(0);
      expect(counts[`GET ${detailApi}`], "the Records request must occur exactly once").toBe(1);
      await browserExpect(page.getByText("Latest grade: B", { exact: true })).toBeVisible();
      expect(requests.toSorted()).toEqual(
        Object.values(domainApis)
          .map((path) => `GET ${path}`)
          .toSorted(),
      );
      await expectReportsScope(page);
      expect(requests.toSorted()).toEqual(
        Object.values(domainApis)
          .map((path) => `GET ${path}`)
          .toSorted(),
      );
    });
  }, 30_000);

  it("remembers a confirmed domain section without requesting the monitored domain list", async () => {
    await openFixture(async (page, requests) => {
      await page.goto(`${origin}${recordsPath}/subdomains`);
      await browserExpect(
        page.getByRole("heading", { name: "No subdomains observed" }),
      ).toBeVisible();
      await expectReportsScope(page);
      expect(requests).not.toContain("GET /api/v1/domains");
      expect(requests.filter((request) => request === `GET ${detailApi}`)).toHaveLength(1);
    });
  }, 30_000);

  it("keeps the same return links and exactly one active section on every detail route", async () => {
    await openFixture(async (page) => {
      await page.goto(`${origin}${recordsPath}/subdomains`);
      await browserExpect(
        page.getByRole("heading", { name: "No subdomains observed" }),
      ).toBeVisible();
      const nav = navFor(page);
      await browserExpect(
        page.getByRole("button", { name: "Show later domain sections" }),
      ).toBeVisible();
      await browserExpect(
        nav.getByRole("link", { name: "Subdomains", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await nav.getByRole("link", { name: "Records", exact: true }).click();
      await browserExpect(
        page.getByRole("heading", { name: `DNS records for ${domain}` }),
      ).toBeVisible();
      for (const [suffix, active] of sections) {
        await page.goto(`${origin}${recordsPath}${suffix}`);
        await browserExpect(nav.getByRole("link")).toHaveText(sections.map(([, label]) => label));
        await browserExpect(nav.locator('a[aria-current="page"]')).toHaveText(active);
        await browserExpect(nav.getByRole("link", { name: active, exact: true })).toHaveAttribute(
          "href",
          `${recordsPath}${suffix}`,
        );
        await browserExpect(
          page.getByRole("link", { name: "Back to domains", exact: true }),
        ).toHaveAttribute("href", "/domains");
      }
    });
  }, 60_000);

  it("starts native domain confirmations on Cancel and preserves focus and the busy guard", async () => {
    const finished = Promise.withResolvers();
    await openFixture(
      async (page, requests) => {
        try {
          await page.goto(`${origin}${recordsPath}`);
          for (const [triggerName, dialogName] of [
            ["Prepare testing policy", "Confirm testing policy preparation"],
            ["Enforce without a readable incumbent", "Confirm enforce without incumbent"],
            ["Remove domain", "Remove monitored domain"],
          ]) {
            const trigger = page.getByRole("button", { name: triggerName, exact: true });
            const dialog = page.getByRole("alertdialog", { name: dialogName, exact: true });
            await trigger.press("Enter");
            const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
            await browserExpect(cancel).toBeFocused();
            await page.keyboard.press("Escape");
            await browserExpect(dialog).toHaveCount(0);
            await browserExpect(trigger).toBeFocused();
            await trigger.click();
            await cancel.click();
            await browserExpect(dialog).toHaveCount(0);
            await browserExpect(trigger).toBeFocused();
          }
          expect(requests.filter((entry) => entry.startsWith("DELETE "))).toEqual([]);

          await page.getByRole("button", { name: "Remove domain", exact: true }).press("Enter");
          const dialog = page.getByRole("alertdialog", { name: "Remove monitored domain" });
          await dialog.getByRole("button", { name: "Remove domain", exact: true }).click();
          const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
          await browserExpect(cancel).toBeDisabled();
          await page.keyboard.press("Escape");
          await browserExpect(dialog).toBeVisible();
          await browserExpect
            .poll(() => requests.filter((entry) => entry.startsWith("DELETE ")))
            .toEqual([`DELETE ${detailApi}`]);
          finished.resolve();
          await browserExpect(cancel).toBeEnabled();
          await cancel.click();
          await browserExpect(dialog).toHaveCount(0);
          await browserExpect(
            page.getByRole("button", { name: "Remove domain", exact: true }),
          ).toBeFocused();
        } finally {
          finished.resolve();
        }
      },
      async (route) => {
        await finished.promise;
        return route.fulfill({ status: 503, json: { status: "error" } });
      },
    );
  }, 30_000);

  it.each([
    {
      trigger: "Prepare testing policy",
      name: "Confirm testing policy preparation",
      description: /No DNS record is written by this action/iu,
    },
    {
      trigger: "Enforce without a readable incumbent",
      name: "Confirm enforce without incumbent",
      description: /publicly serves an enforce policy with a max_age of 7200 seconds/iu,
    },
    {
      trigger: "Confirm DNS discovery",
      name: "Confirm published discovery",
      description: /check the discovery TXT against this stored policy id/iu,
    },
    {
      trigger: "Review address change",
      name: "Confirm address change",
      description: /changes the report address and requires the DNS changes shown above/iu,
    },
  ])(
    "announces the consequence inside the domain dialog: $name",
    async (scenario) => {
      await openFixture(
        async (page) => {
          if (scenario.trigger === "Confirm DNS discovery") await serveStoredMtasts(page);
          await page.goto(`${origin}${recordsPath}`);
          if (scenario.trigger === "Enforce without a readable incumbent") {
            await page.getByRole("spinbutton", { name: "Enforce max_age in seconds" }).fill("7200");
          }
          if (scenario.trigger === "Review address change") {
            await page.getByLabel("Ingest mode", { exact: true }).selectOption("per-zone");
            await page.getByRole("button", { name: "Preview changes", exact: true }).click();
          }
          await page.getByRole("button", { name: scenario.trigger, exact: true }).click();
          const dialog = page.getByRole("alertdialog", { name: scenario.name, exact: true });
          await browserExpect(dialog).toBeVisible();

          // An inert background paragraph can still appear in DOM-derived accessibility checks.
          const accessibility = await page.context().newCDPSession(page);
          await browserExpect
            .poll(async () => {
              const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
              return (
                nodes.find(
                  (node) =>
                    !node.ignored &&
                    node.role?.value === "alertdialog" &&
                    node.name?.value === scenario.name,
                )?.description?.value ?? ""
              );
            })
            .toMatch(scenario.description);
        },
        async (route) => {
          const request = route.request();
          if (request.method() !== "PATCH" || new URL(request.url()).pathname !== detailApi) {
            return route.abort();
          }
          expect(request.postDataJSON()).toEqual({ ingestMode: "per-zone", preview: true });
          return route.fulfill({
            json: {
              status: "ok",
              data: {
                change: {
                  currentIngestMode: "central",
                  requestedIngestMode: "per-zone",
                  currentIsActive: true,
                  requestedIsActive: true,
                  currentReportAddress: detail.reportAddress,
                  resultingReportAddress: `reports@${domain}`,
                  effect: "report-address-changed",
                  consequence: "Receivers will use the new address after DNS changes propagate.",
                  requiredRecordChanges: [],
                },
              },
            },
          });
        },
      );
    },
    30_000,
  );

  it.each([
    {
      label: "initial enforcement",
      field: "Enforce max_age in seconds",
      button: "Enforce without a readable incumbent",
    },
    {
      label: "pre-publication enforcement",
      field: "Enforce max_age in seconds",
      button: "Enforce before first publication",
      stored: { discovery: "pending" },
    },
    {
      label: "testing refresh",
      field: "New max_age in seconds",
      button: "Refresh testing policy",
      stored: { discovery: "published" },
    },
    {
      label: "enforce update",
      field: "New max_age in seconds",
      button: "Set enforce max_age",
      stored: { discovery: "published", mode: "enforce" },
    },
  ])(
    "describes invalid settings input for $label max_age",
    async (scenario) => {
      await openFixture(async (page) => {
        if (scenario.stored) await serveStoredMtasts(page, scenario.stored);
        await page.goto(`${origin}${recordsPath}`);
        const maxAge = page.getByRole("spinbutton", { name: scenario.field, exact: true });
        const action = page.getByRole("button", { name: scenario.button, exact: true });

        await maxAge.fill("1");
        await browserExpect(maxAge).toHaveAttribute("aria-invalid", "true");
        await browserExpect(maxAge).toHaveAccessibleDescription(
          /whole number from 300 to 31,557,600 seconds/iu,
        );
        await browserExpect(
          page.getByText(/whole number from 300 to 31,557,600 seconds/iu),
        ).toBeVisible();
        await browserExpect(action).toBeDisabled();
        if (scenario.stored) {
          await maxAge.fill("86400");
          await browserExpect(maxAge).toHaveAttribute("aria-invalid", "true");
          await browserExpect(maxAge).toHaveAccessibleDescription(
            /other than the current 86,400 seconds/iu,
          );
          await browserExpect(action).toBeDisabled();
        }
        await maxAge.fill("7200");
        await browserExpect(maxAge).not.toHaveAttribute("aria-invalid", "true");
        await browserExpect(action).toBeEnabled();
      });
    },
    30_000,
  );

  it("describes invalid settings input for a blank identity key", async () => {
    await openFixture(async (page, requests) => {
      await page.route(`${origin}/api/v1/roles`, (route) =>
        route.fulfill({
          json: {
            status: "ok",
            data: {
              authorizationBootstrapOpen: false,
              configuredAdmins: [],
              currentIdentity: {
                identityKey: "admin@example.invalid",
                role: "admin",
                source: "assignment",
                bootstrapOpen: false,
              },
              assignments: [],
            },
          },
        }),
      );
      await page.goto(`${origin}/roles`);
      const form = page.getByRole("form", { name: "Assign a role" });
      const identity = form.getByRole("textbox", { name: "Identity key" });
      const save = form.getByRole("button", { name: "Save role" });
      for (const value of ["   ", ""]) {
        await identity.fill(value);
        await save.click();
        await browserExpect(identity).toHaveAttribute("aria-invalid", "true");
        await browserExpect(identity).toHaveAccessibleDescription("Enter an identity key.");
        await browserExpect(form.getByRole("alert")).toHaveText("Enter an identity key.");
        await identity.fill("automation-client");
        await browserExpect(identity).not.toHaveAttribute("aria-invalid", "true");
      }
      expect(requests.filter((entry) => entry.startsWith("PUT "))).toEqual([]);
    });
  }, 30_000);

  it.each([
    {
      field: "Policy domain (optional)",
      value: "bad..example.invalid",
      corrected: "example.invalid",
      error: /valid policy domain/iu,
    },
    {
      field: "To date (optional)",
      value: "2026-11-01",
      corrected: "2026-11-03",
      error: /end date must be on or after the start date/iu,
    },
    {
      field: "Maximum rows",
      value: "0",
      corrected: "20",
      error: /row limit must be a whole number/iu,
    },
  ])(
    "describes invalid settings input for bulk export: $field",
    async (scenario) => {
      await openFixture(async (page, requests) => {
        await page.goto(`${origin}/data-export`);
        const form = page.getByRole("region", { name: "Prepare an export" });
        const field = form.getByLabel(scenario.field, { exact: true });
        if (scenario.field === "To date (optional)") {
          await form.getByLabel("From date (optional)").fill("2026-11-02");
        }
        await field.fill(scenario.value);
        await form.getByRole("button", { name: "Download export" }).click();
        await browserExpect(field).toHaveAttribute("aria-invalid", "true");
        await browserExpect(field).toHaveAccessibleDescription(scenario.error);
        await browserExpect(form.getByText(scenario.error)).toBeVisible();
        await field.fill(scenario.corrected);
        await browserExpect(field).not.toHaveAttribute("aria-invalid", "true");
        expect(requests.filter((entry) => entry.startsWith("GET /api/v1/export?"))).toEqual([]);
      });
    },
    30_000,
  );

  it("starts a managed-record restore confirmation on Cancel and returns to its trigger", async () => {
    await openFixture(async (page, requests) => {
      const observedAt = "2026-11-30T12:00:00.000Z";
      await page.route(`${origin}/api/v1/managed-records?policyDomain=${domain}`, (route) =>
        route.fulfill({
          json: {
            status: "ok",
            data: {
              policyDomain: domain,
              records: [
                {
                  recordKey: "example-spf",
                  recordKind: "spf",
                  recordName: domain,
                  recordType: "TXT",
                  management: "managed",
                  previous: { state: "present", observedAt, values: ["v=spf1 -all"] },
                  current: { state: "present", observedAt, values: ["v=spf1 ~all"] },
                  restore: { available: true, value: "v=spf1 -all" },
                },
              ],
            },
          },
        }),
      );
      await page.goto(`${origin}${recordsPath}/managed-records`);
      const trigger = page.getByRole("button", { name: "Restore known-good value" });
      const dialog = page.getByRole("alertdialog", {
        name: "Restore the previous verified value?",
      });
      for (const dismiss of ["Escape", "Cancel"]) {
        await trigger.press("Enter");
        const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
        await browserExpect(cancel).toBeFocused();
        if (dismiss === "Escape") await page.keyboard.press("Escape");
        else await cancel.click();
        await browserExpect(dialog).toHaveCount(0);
        await browserExpect(trigger).toBeFocused();
      }
      expect(requests.filter((entry) => entry.startsWith("POST "))).toEqual([]);
    });
  }, 30_000);

  it("puts Cancel first and focuses it when removing a role assignment", async () => {
    await openFixture(async (page) => {
      const identityKey = "automation-client";
      await page.route(`${origin}/api/v1/roles`, (route) =>
        route.fulfill({
          json: {
            status: "ok",
            data: {
              authorizationBootstrapOpen: true,
              configuredAdmins: [],
              currentIdentity: {
                identityKey: "admin@example.invalid",
                role: "admin",
                source: "bootstrap-open",
                bootstrapOpen: true,
              },
              assignments: [
                {
                  identityKey,
                  role: "viewer",
                  updatedAt: "2026-11-30T12:00:00.000Z",
                  updatedBy: "admin@example.invalid",
                },
              ],
            },
          },
        }),
      );
      await page.goto(`${origin}/roles`);
      await page.getByRole("button", { name: `Edit role for ${identityKey}`, exact: true }).click();
      await page
        .getByRole("button", { name: "Remove role assignment", exact: true })
        .press("Enter");
      const actions = page.getByRole("button", { name: /^(Cancel|Confirm remove)$/u });
      await browserExpect(actions).toHaveCount(2);
      await browserExpect(actions.first()).toHaveAccessibleName("Cancel");
      await browserExpect(actions.first()).toBeFocused();
    });
  }, 30_000);

  it("copies distinct DNS evidence and shows pending and terminal Verify feedback", async () => {
    const answer = Promise.withResolvers();
    await openFixture(
      async (page, requests) => {
        // Fake only the external clipboard, so the test never changes the operator's clipboard.
        await page.addInitScript(() => {
          Object.defineProperty(navigator, "clipboard", {
            value: {
              writeText: async (value) => window.sessionStorage.setItem("clipboard", value),
            },
          });
        });
        try {
          await page.goto(`${origin}${recordsPath}`);
          const table = page.getByRole("table", { name: "Required DNS records", exact: true });
          const row = table.getByRole("row").filter({ hasText: dmarcName });
          await browserExpect(row.getByText(dmarcObserved, { exact: true })).toBeVisible();
          await browserExpect(row.getByText(dmarcExpected, { exact: true })).toBeVisible();
          const address = page.getByRole("button", {
            name: "Copy value for report address",
            exact: true,
          });
          await browserExpect(address).toHaveText("Copy value");
          await address.click();
          expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
            detail.reportAddress,
          );
          await browserExpect(
            page.getByRole("button", { name: "Copied value for report address", exact: true }),
          ).toHaveText("Copied");
          const observed = row.getByRole("button", {
            name: `Copy value for ${dmarcName} (observed 1)`,
            exact: true,
          });
          await browserExpect(observed).toHaveText("Copy value");
          await observed.click();
          expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
            dmarcObserved,
          );
          const expected = row.getByRole("button", {
            name: `Copy value for ${dmarcName} (expected)`,
            exact: true,
          });
          await browserExpect(expected).toHaveText("Copy value");
          await expected.click();
          expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
            dmarcExpected,
          );

          const verify = page.getByRole("button", { name: `Verify DNS now for ${domain}` });
          await browserExpect(verify).toHaveText("Verify DNS now");
          await verify.click();
          const checking = page.getByRole("button", {
            name: `Checking DNS… for ${domain}`,
            exact: true,
          });
          await browserExpect(checking).toBeDisabled();
          await browserExpect(checking).toHaveText("Checking DNS…");
          answer.resolve();
          await browserExpect(
            page
              .locator("[data-sonner-toast]")
              .getByText("DNS check complete. Some records still need attention."),
          ).toBeVisible();

          const danger = page.getByRole("region", { name: "Remove monitored domain" });
          await browserExpect(danger.getByRole("button", { name: "Remove domain" })).toBeVisible();
          await browserExpect(
            danger.getByRole("button", { name: `Verify DNS now for ${domain}` }),
          ).toHaveCount(0);
          await danger.getByRole("button", { name: "Remove domain" }).click();
          const confirmation = page.getByRole("alertdialog", { name: "Remove monitored domain" });
          const cancel = confirmation.getByRole("button", { name: "Cancel", exact: true });
          await browserExpect(cancel).toBeFocused();
          await cancel.click();
          expect(requests.filter((item) => !item.startsWith("GET "))).toEqual([
            `POST ${detailApi}/verify`,
          ]);
        } finally {
          answer.resolve();
        }
      },
      async (route) => {
        if (
          route.request().method() !== "POST" ||
          new URL(route.request().url()).pathname !== `${detailApi}/verify`
        )
          return route.abort();
        await answer.promise;
        return route.fulfill({
          json: { status: "ok", data: { verification: detail.verification } },
        });
      },
    );
  }, 30_000);

  it("announces console provider DNS publication outcomes and preserves independent verification", async () => {
    const providerUrl = `${origin}${detailApi}/provider-dns`;
    const verifyUrl = `${origin}${detailApi}/verify`;
    const detailUrl = `${origin}${detailApi}`;
    const customerRecord = detail.requiredRecords[0];
    const zone = { id: "zone-1", name: domain };
    let providerConfigured = false;
    let domainVerified = false;
    let nextProviderOutcome = { kind: "error" };

    await openFixture(async (page) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (value) => window.sessionStorage.setItem("clipboard", value),
          },
        });
      });

      await page.route(detailUrl, async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              domain: {
                ...detail,
                providerDnsConfigured: providerConfigured,
                ...(domainVerified
                  ? {
                      health: {
                        status: "verified",
                        observedAt: "2026-11-30T12:05:00.000Z",
                        isStale: false,
                        actionNeededCount: 0,
                      },
                      verification: {
                        status: "verified",
                        checkedAt: "2026-11-30T12:05:00.000Z",
                        missingRecords: [],
                        records: [
                          {
                            name: dmarcName,
                            status: "published",
                            detail: null,
                            observed: [dmarcExpected],
                            suggestedValue: null,
                          },
                          detail.verification.records[1],
                        ],
                      },
                    }
                  : {}),
              },
            },
          },
        });
      });

      await page.route(providerUrl, async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postData()).toBeNull();
        if (nextProviderOutcome.kind === "error") {
          return route.fulfill({
            status: 500,
            json: { status: "error", error: { message: "Provider DNS request failed." } },
          });
        }
        return route.fulfill({
          json: { status: "ok", data: { publication: nextProviderOutcome.publication } },
        });
      });

      await page.route(verifyUrl, async (route) => {
        expect(route.request().method()).toBe("POST");
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              verification: domainVerified
                ? {
                    status: "verified",
                    checkedAt: "2026-11-30T12:05:00.000Z",
                    missingRecords: [],
                    records: [
                      {
                        name: dmarcName,
                        status: "published",
                        detail: null,
                        observed: [dmarcExpected],
                        suggestedValue: null,
                      },
                      detail.verification.records[1],
                    ],
                  }
                : detail.verification,
            },
          },
        });
      });

      // 1. Without provider configured, host names are copyable and provider publication is absent.
      await page.goto(origin + recordsPath);
      const table = page.getByRole("table", { name: "Required DNS records", exact: true });
      const row = table.getByRole("row").filter({ hasText: dmarcName });
      const copyHost = row.getByRole("button", {
        name: `Copy value for ${dmarcName} (host name)`,
        exact: true,
      });
      await browserExpect(copyHost).toHaveText("Copy value");
      await copyHost.click();
      expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(dmarcName);
      await browserExpect(
        row.getByRole("button", {
          name: `Copied value for ${dmarcName} (host name)`,
          exact: true,
        }),
      ).toHaveText("Copied");
      await browserExpect(
        page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]'),
      ).toHaveText(`Copied value for ${dmarcName} (host name).`);
      await browserExpect(
        page.getByRole("button", { name: "Publish via DNS provider", exact: true }),
      ).toHaveCount(0);

      // 2. With provider configured, exercise all 5 outcomes and independent verification.
      providerConfigured = true;
      await page.reload();
      const publishButton = page.getByRole("button", {
        name: "Publish via DNS provider",
        exact: true,
      });
      await browserExpect(publishButton).toBeVisible();

      nextProviderOutcome = { kind: "error" };
      await publishButton.click();
      await browserExpect(page.locator('[data-provider-dns-outcome="error"]')).toBeVisible();
      await browserExpect(page.locator('[data-provider-dns-outcome="error"]')).toContainText(
        "Provider DNS request failed.",
      );
      await browserExpect(table).toBeVisible();
      await browserExpect(liveStatus(page)).toBeEmpty();

      nextProviderOutcome = {
        kind: "ok",
        publication: {
          status: "raw-records",
          records: [customerRecord],
          reason: "provider-unavailable",
        },
      };
      await publishButton.click();
      await browserExpect(
        page.locator('[data-provider-dns-outcome="manual-fallback"]'),
      ).toBeVisible();
      await browserExpect(table).toBeVisible();
      await browserExpect(liveStatus(page)).toHaveText(/DNS publication.*manual fallback/iu);

      nextProviderOutcome = {
        kind: "ok",
        publication: {
          status: "zone-not-in-scope",
          domain,
          records: [customerRecord],
        },
      };
      await publishButton.click();
      await browserExpect(page.locator('[data-provider-dns-outcome="out-of-scope"]')).toBeVisible();
      await browserExpect(liveStatus(page)).toHaveText(/DNS publication.*out of scope/iu);

      nextProviderOutcome = {
        kind: "ok",
        publication: {
          status: "unconfirmed",
          zone,
          records: [customerRecord],
          published: [customerRecord],
          pending: [customerRecord],
        },
      };
      await publishButton.click();
      await browserExpect(page.locator('[data-provider-dns-outcome="unconfirmed"]')).toBeVisible();
      await browserExpect(liveStatus(page)).toHaveText(/DNS publication.*unconfirmed/iu);
      await browserExpect(page.locator('[data-domain-verification="incomplete"]')).toBeVisible();

      // Provider reports confirmed, but independent DNS verification still decides incomplete.
      domainVerified = false;
      nextProviderOutcome = {
        kind: "ok",
        publication: {
          status: "confirmed",
          zone,
          records: [customerRecord],
          published: [customerRecord],
        },
      };
      await publishButton.click();
      const outcome = page.locator('[data-provider-dns-outcome="confirmed"]');
      await browserExpect(outcome).toBeVisible();
      await browserExpect(outcome).not.toHaveAttribute("role", "status");
      await browserExpect(liveStatus(page)).toHaveText(/DNS publication.*confirmed/iu);
      await browserExpect(page.locator('[data-domain-verification="incomplete"]')).toBeVisible();

      // Once independent DNS verification observes the record, the result becomes verified.
      domainVerified = true;
      await publishButton.click();
      await browserExpect(page.locator('[data-provider-dns-outcome="confirmed"]')).toBeVisible();
      await browserExpect(page.locator('[data-domain-verification="verified"]')).toBeVisible();
      await browserExpect(row).toContainText("Published");
    });
  }, 30_000);
});
