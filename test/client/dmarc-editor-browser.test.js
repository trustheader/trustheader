import { expect as browserExpect, chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDmarcRecord } from "../../src/assessment/checks/dmarc/record.ts";
import {
  detail,
  detailApi,
  dmarcName,
  domain,
  fixtures,
  origin,
  recordsPath,
} from "../support/domain-detail-fixture.js";

let browser;
let script;

beforeAll(async () => {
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

async function openEditorPage(path, apiFixtures) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
  const apiRequests = [];
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (value) => window.sessionStorage.setItem("clipboard", value) },
    });
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
      if (request.method() !== "GET") return route.abort();
      const key = `${url.pathname}${url.search}`;
      return apiFixtures.has(key)
        ? route.fulfill({ json: { status: "ok", data: apiFixtures.get(key) } })
        : route.fulfill({
            status: 404,
            json: { status: "error", error: { message: "No fixture for this read." } },
          });
    }
    if (url.pathname === "/fixture.js") {
      return route.fulfill({ contentType: "text/javascript", body: script });
    }
    if (request.isNavigationRequest()) {
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><div id="root"></div><script src="/fixture.js"></script></html>',
      });
    }
    return route.abort();
  });
  await page.goto(`${origin}${path}`);
  return { page, apiRequests };
}

describe("guided DMARC record editor in Chromium", () => {
  it("describes the URI inputs and associates each DMARC URI error with its own field", async () => {
    const { page } = await openEditorPage(recordsPath, fixtures);
    try {
      const editor = page.getByRole("region", { name: "Guided DMARC record editor" });
      const aggregate = editor.getByRole("textbox", { name: "Aggregate reporting URIs (rua)" });
      const failure = editor.getByRole("textbox", { name: "Failure reporting URIs (ruf)" });

      await aggregate.fill("not-a-uri");
      await browserExpect(aggregate).toHaveAttribute("aria-invalid", "true");
      await browserExpect(aggregate).toHaveAccessibleDescription(
        /comma-separated reporting URIs.*Tag rua contains an invalid URI/iu,
      );
      await browserExpect(failure).not.toHaveAttribute("aria-invalid", "true");
      await browserExpect(failure).toHaveAccessibleDescription(
        "Optional comma-separated URIs for individual failure reports.",
      );

      await aggregate.fill("mailto:reports@example.invalid");
      await failure.fill("mailto:reports@example.invalid,");
      await browserExpect(failure).toHaveAttribute("aria-invalid", "true");
      await browserExpect(failure).toHaveAccessibleDescription(
        /comma-separated URIs.*Tag ruf contains an empty URI/iu,
      );
      await browserExpect(aggregate).not.toHaveAttribute("aria-invalid", "true");
      await browserExpect(aggregate).toHaveAccessibleDescription(
        /^Comma-separated reporting URIs/iu,
      );
      await browserExpect(aggregate).not.toHaveAccessibleDescription(/invalid URI/iu);
      await browserExpect(
        editor.getByRole("group", { name: "Failure reporting options (fo)" }),
      ).toHaveAccessibleDescription(/0 and 1 cannot be combined/iu);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("starts from the observed record on the domain records page, updates the preview, keeps unknown tags, and copies a round-trippable record", async () => {
    const observedDmarc =
      "v=DMARC1; p=quarantine; sp=none; np=reject; adkim=s; aspf=r; t=y; rua=mailto:agg@example.invalid; ruf=mailto:forensic@example.invalid; fo=1:d; future=opaque-value";
    const domainFixtures = new Map(fixtures);
    domainFixtures.set(detailApi, {
      domain: {
        ...detail,
        verification: {
          ...detail.verification,
          records: [
            {
              kind: "dmarc-policy",
              name: dmarcName,
              status: "mismatch",
              detail: "Observed DMARC record differs from expected.",
              observed: [observedDmarc],
              suggestedValue: `${observedDmarc},mailto:reports@receiver.invalid`,
            },
            detail.verification.records[1],
          ],
        },
      },
    });

    const { page } = await openEditorPage(recordsPath, domainFixtures);
    try {
      const editor = page.getByRole("region", { name: "Guided DMARC record editor" });
      await browserExpect(editor).toBeVisible();
      await browserExpect(editor).toContainText(/not been published/iu);
      await browserExpect(editor.getByRole("button", { name: /publish/iu })).toHaveCount(0);

      await browserExpect(editor.getByLabel("Policy (p)")).toHaveValue("quarantine");
      await browserExpect(editor.getByLabel("Subdomain policy (sp)")).toHaveValue("none");
      await browserExpect(editor.getByLabel("Non-existent subdomain policy (np)")).toHaveValue(
        "reject",
      );
      await browserExpect(editor.getByLabel("DKIM alignment (adkim)")).toHaveValue("s");
      await browserExpect(editor.getByLabel("SPF alignment (aspf)")).toHaveValue("r");
      await browserExpect(editor.getByLabel("Test mode (t)")).toHaveValue("y");
      await browserExpect(editor.getByLabel("Aggregate reporting URIs (rua)")).toHaveValue(
        "mailto:agg@example.invalid",
      );
      await browserExpect(editor.getByLabel("Failure reporting URIs (ruf)")).toHaveValue(
        "mailto:forensic@example.invalid",
      );
      await browserExpect(editor.getByRole("checkbox", { name: /^1\b/u })).toBeChecked();
      await browserExpect(editor.getByRole("checkbox", { name: /^d\b/u })).toBeChecked();

      await editor.getByLabel("Policy (p)").selectOption("reject");
      await editor.getByLabel("Subdomain policy (sp)").selectOption("quarantine");
      await editor.getByLabel("Non-existent subdomain policy (np)").selectOption("none");
      await editor.getByLabel("DKIM alignment (adkim)").selectOption("r");
      await editor.getByLabel("SPF alignment (aspf)").selectOption("s");
      await editor.getByLabel("Test mode (t)").selectOption("n");
      await editor
        .getByLabel("Aggregate reporting URIs (rua)")
        .fill("mailto:agg@example.invalid, https://reports.example.invalid/dmarc");
      await editor.getByLabel("Failure reporting URIs (ruf)").fill("mailto:fail@example.invalid");
      await editor.getByRole("checkbox", { name: /^0\b/u }).check();
      await editor.getByRole("checkbox", { name: /^s\b/u }).check();
      await editor.getByRole("checkbox", { name: /^d\b/u }).uncheck();

      const copyButton = editor.getByRole("button", {
        name: "Copy value for DMARC record preview",
        exact: true,
      });
      await browserExpect(copyButton).toBeVisible();
      await copyButton.click();

      const copied = await page.evaluate(() => sessionStorage.getItem("clipboard"));
      expect(typeof copied).toBe("string");
      const parsed = parseDmarcRecord(copied ?? "");
      expect(parsed.valid).toBe(true);
      expect(parsed.tags.p).toBe("reject");
      expect(parsed.tags.sp).toBe("quarantine");
      expect(parsed.tags.np).toBe("none");
      expect(parsed.tags.adkim).toBe("r");
      expect(parsed.tags.aspf).toBe("s");
      expect(parsed.tags.t).toBe("n");
      expect(parsed.tags.rua?.map((entry) => entry.uri)).toEqual([
        "mailto:agg@example.invalid",
        "https://reports.example.invalid/dmarc",
      ]);
      expect(parsed.tags.ruf?.map((entry) => entry.uri)).toEqual(["mailto:fail@example.invalid"]);
      expect(parsed.tags.fo).toEqual(["0", "s"]);
      expect(parsed.unknownTags).toEqual({ future: "opaque-value" });
    } finally {
      await page.close();
    }
  }, 30_000);

  it("edits and copies from the observed record on the domain rollout page without extra API requests", async () => {
    const observedDmarc =
      "v=DMARC1; p=none; sp=quarantine; adkim=r; aspf=s; rua=mailto:agg@example.invalid; customtag=keep-me";
    const rolloutFixtures = new Map([
      ["/api/v1/viewer", { viewer: { identity: "operator@example.invalid", role: "operator" } }],
      [
        "/api/v1/rollout",
        {
          assessments: [
            {
              policyDomain: domain,
              observedRecord: observedDmarc,
              observationWindow: {
                observedSince: "2026-08-01T00:00:00.000Z",
                observedUntil: "2026-08-20T00:00:00.000Z",
                observedDays: 19,
                minimumDays: 30,
                adequate: false,
                detail: "19 days of report evidence are available.",
              },
              currentStage: {
                kind: "monitoring",
                label: "Monitoring (p=none)",
                policy: "none",
                effectivePolicy: "none",
                mechanism: "none",
                pct: null,
                testing: null,
                observedAt: "2026-08-20T00:00:00.000Z",
                enteredAt: "2026-08-01T00:00:00.000Z",
                daysInStage: 19,
                isStalled: false,
              },
              nextStep: null,
              nextAction: null,
              recommendation: "hold",
              recommendationDetail: "Observation window is incomplete.",
              readiness: {
                state: "cannot-evaluate",
                suitableForEnforcement: false,
                conservative: true,
                hasObservedSources: false,
                blockingSourceCount: 0,
                basis: "Insufficient window.",
                blockers: [],
              },
              blockers: [],
              senderRemediations: [],
              impacts: [],
              warnings: [],
            },
          ],
        },
      ],
    ]);

    const { page, apiRequests } = await openEditorPage(
      `/rollout?domain=${domain}`,
      rolloutFixtures,
    );
    try {
      const editor = page.getByRole("region", { name: "Guided DMARC record editor" });
      await browserExpect(editor).toBeVisible();
      await browserExpect(editor).toContainText(/not been published/iu);
      await browserExpect(editor.getByLabel("Policy (p)")).toHaveValue("none");
      await browserExpect(editor.getByLabel("Subdomain policy (sp)")).toHaveValue("quarantine");

      await editor.getByLabel("Policy (p)").selectOption("quarantine");
      await editor.getByLabel("Test mode (t)").selectOption("y");
      await editor
        .getByRole("button", { name: "Copy value for DMARC record preview", exact: true })
        .click();

      const copied = await page.evaluate(() => sessionStorage.getItem("clipboard"));
      expect(typeof copied).toBe("string");
      const parsed = parseDmarcRecord(copied ?? "");
      expect(parsed.valid).toBe(true);
      expect(parsed.tags.p).toBe("quarantine");
      expect(parsed.tags.t).toBe("y");
      expect(parsed.tags.sp).toBe("quarantine");
      expect(parsed.tags.adkim).toBe("r");
      expect(parsed.tags.aspf).toBe("s");
      expect(parsed.tags.rua?.map((entry) => entry.uri)).toEqual(["mailto:agg@example.invalid"]);
      expect(parsed.unknownTags).toEqual({ customtag: "keep-me" });
      expect(apiRequests).toEqual(["GET /api/v1/viewer", "GET /api/v1/rollout"]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("preserves legacy pct sampling and renders observed warnings until the operator explicitly opts into conversion", async () => {
    const observedDmarc = "v=DMARC1; p=reject; pct=10; rua=mailto:agg@example.invalid";
    const domainFixtures = new Map(fixtures);
    domainFixtures.set(detailApi, {
      domain: {
        ...detail,
        verification: {
          ...detail.verification,
          records: [
            {
              kind: "dmarc-policy",
              name: dmarcName,
              status: "mismatch",
              detail: "Observed DMARC record uses legacy percentage sampling.",
              observed: [observedDmarc],
              suggestedValue: "v=DMARC1; p=reject; t=n; rua=mailto:agg@example.invalid",
            },
            detail.verification.records[1],
          ],
        },
      },
    });

    const { page } = await openEditorPage(recordsPath, domainFixtures);
    try {
      const editor = page.getByRole("region", { name: "Guided DMARC record editor" });
      await browserExpect(editor).toBeVisible();

      const warningsCallout = editor.locator("[data-dmarc-observed-warnings]");
      await browserExpect(warningsCallout).toBeVisible();
      await browserExpect(warningsCallout).toContainText(
        /pct tag is legacy syntax and is not part of RFC 9989/iu,
      );

      const previewValue = editor.locator("[data-dmarc-preview-value]");
      await browserExpect(previewValue).toHaveText(observedDmarc);

      const removeSamplingCheckbox = editor.getByRole("checkbox", {
        name: "Remove legacy sampling (pct=10)",
        exact: true,
      });
      await browserExpect(removeSamplingCheckbox).not.toBeChecked();
      await browserExpect(editor.getByRole("button", { name: "Reset to observed" })).toHaveCount(0);

      await removeSamplingCheckbox.check();

      await browserExpect(editor.getByRole("button", { name: "Reset to observed" })).toBeVisible();
      await browserExpect(editor.locator("[data-dmarc-legacy-sampling]")).toContainText(
        /increases enforcement to 100% of failing mail under p=reject/iu,
      );
      await browserExpect(editor.locator("[data-dmarc-legacy-sampling]")).toContainText(
        /readiness evidence is complete/iu,
      );
      await browserExpect(previewValue).toHaveText(
        "v=DMARC1; p=reject; rua=mailto:agg@example.invalid",
      );

      await editor
        .getByRole("button", { name: "Copy value for DMARC record preview", exact: true })
        .click();

      const copied = await page.evaluate(() => sessionStorage.getItem("clipboard"));
      expect(copied).toBe("v=DMARC1; p=reject; rua=mailto:agg@example.invalid");
      const parsed = parseDmarcRecord(copied ?? "");
      expect(parsed.valid).toBe(true);
      expect(parsed.tags.p).toBe("reject");
      expect(parsed.tags.pct).toBeNull();

      await editor.getByRole("button", { name: "Reset to observed" }).click();
      await browserExpect(removeSamplingCheckbox).not.toBeChecked();
      await browserExpect(previewValue).toHaveText(observedDmarc);
      await browserExpect(editor.getByRole("button", { name: "Reset to observed" })).toHaveCount(0);
    } finally {
      await page.close();
    }
  }, 30_000);
});
