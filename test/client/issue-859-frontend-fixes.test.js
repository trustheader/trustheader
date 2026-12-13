import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  clearRememberedPolicyDomain,
  resolvePolicyDomainScope,
  writeRememberedPolicyDomain,
} from "../../src/client/app-shell.jsx";
import { AssessmentSurfacePage } from "../../src/client/assessment-surface.jsx";
import { datetimeLocalValue } from "../../src/client/compliance.jsx";
import { DiagnosticsView } from "../../src/client/diagnostics.jsx";
import { HostedSpfState } from "../../src/client/domain-hosted-spf.jsx";
import DomainLockdownPage from "../../src/client/domain-lockdown.jsx";
import DomainManagedRecordsPage from "../../src/client/domain-managed-records.jsx";
import { domainManagementView } from "../../src/client/domain-management.jsx";
import { domainFromReporterPath } from "../../src/client/domain-reporters.jsx";
import { TlsPolicyEffectiveness } from "../../src/client/domain-tls-policy.jsx";
import {
  CorrespondentEvidence,
  loadCorrespondentPosture,
} from "../../src/client/inbound-correspondent.jsx";
import { SignalList } from "../../src/client/inbound-signals.jsx";
import { ReportSurfacePage } from "../../src/client/report-surface.jsx";
import { fetchJson } from "../../src/client/surface-shared.jsx";
import { TlsSurfacePage } from "../../src/client/tls-surface.jsx";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

describe("issue #859 frontend and local DX regression coverage", () => {
  it("handles non-JSON HTML error responses and forwards AbortSignal in fetchJson", async () => {
    const controller = new AbortController();
    const request = vi.fn(
      async () =>
        new Response("<html><body>Access login required</body></html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
    );

    await expect(
      fetchJson("/api/v1/overview", { request, signal: controller.signal }),
    ).rejects.toThrow("The request failed with 502.");
    expect(request).toHaveBeenCalledWith(
      "/api/v1/overview",
      expect.objectContaining({
        headers: { accept: "application/json" },
        signal: controller.signal,
      }),
    );
  });

  it("round-trips UTC ISO timestamps through datetimeLocalValue without timezone shift", () => {
    const iso = "2026-08-24T18:15:30.000Z";
    const localInput = datetimeLocalValue(iso);
    expect(localInput).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u);
    expect(new Date(localInput).toISOString()).toBe(iso);
  });

  it("strips trailing slashes in scope/reporter paths and clears deleted remembered domains", () => {
    const store = new Map();
    const storage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
      removeItem: (key) => store.delete(key),
    };

    writeRememberedPolicyDomain("example.invalid", storage);
    expect(resolvePolicyDomainScope("/reports/", "", storage)).toEqual({
      policyDomain: "example.invalid",
      search: "?policyDomain=example.invalid",
      restored: true,
    });

    clearRememberedPolicyDomain("other.invalid", storage);
    expect(resolvePolicyDomainScope("/reports", "", storage).policyDomain).toBe("example.invalid");

    clearRememberedPolicyDomain("example.invalid", storage);
    expect(resolvePolicyDomainScope("/reports", "", storage)).toEqual({
      policyDomain: null,
      search: "",
      restored: false,
    });

    expect(domainFromReporterPath("/domains/example.invalid/reporters/")).toBe("example.invalid");
    expect(domainManagementView("/domains/%E0%A4%A")).toEqual({ kind: "list", domain: null });
  });

  it("loads correspondent posture from /api/v1/inbound/posture and links signals to correspondents", async () => {
    const posture = {
      tenantId: "default",
      correspondentDomain: "sender.example.invalid",
      assessedAt: "2026-08-24T18:00:00.000Z",
      dmarcRecordValidity: "valid",
      dmarcPolicyStrength: "reject",
      mtaStsState: "enforced",
      score: 94,
      previousScore: 98,
      regressionDetected: true,
    };
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: "ok", data: { postures: [posture] } }), {
          headers: { "content-type": "application/json" },
        }),
    );

    await expect(loadCorrespondentPosture("sender.example.invalid", request)).resolves.toEqual(
      posture,
    );

    const evidenceMarkup = renderToStaticMarkup(
      createElement(CorrespondentEvidence, {
        correspondent: {
          domain: "sender.example.invalid",
          firstSeenAt: "2026-08-20T00:00:00.000Z",
          lastSeenAt: "2026-08-24T00:00:00.000Z",
          volume: 12,
          forwardedVolume: 0,
          listVolume: 0,
          firstContact: false,
          verdictMix: { pass: 10, fail: 2, none: 0, notAssessable: 0 },
          arcEvidence: [],
        },
        extractionLoss: {
          status: "available",
          lostCopies: 0,
          totalCopies: 12,
          reasons: [],
        },
        postureState: { status: "ready", posture },
        quality: { status: "assessable", channels: [] },
      }),
    );
    expect(evidenceMarkup).toContain("94/100");
    expect(evidenceMarkup).toContain("enforced");
    expect(evidenceMarkup).toContain("Posture regression detected");

    const signalMarkup = renderToStaticMarkup(
      createElement(SignalList, {
        signals: [
          {
            id: "sig-1",
            kind: "self-spoof",
            subjectCorrespondentDomain: "sender.example.invalid",
            observedAt: "2026-08-24T18:00:00.000Z",
            receivingChannelId: null,
            qualityState: "assessable",
          },
        ],
        channelDirectory: null,
      }),
    );
    expect(signalMarkup).toContain('href="/inbound/correspondents/sender.example.invalid"');
    expect(signalMarkup).toContain("text-primary");
    expect(signalMarkup).not.toContain("text-accent");
  });

  it("renders subdomain context on lockdown, h1 on unscoped routes, and informational unbound SPF", () => {
    const lockdownMarkup = renderToStaticMarkup(
      createElement(DomainLockdownPage, {
        domain: "example.invalid",
        search: "?subdomain=orphan.example.invalid",
      }),
    );
    expect(lockdownMarkup).toContain("orphan.example.invalid");
    expect(lockdownMarkup).toContain('href="/domains/example.invalid/subdomains"');

    for (const element of [
      createElement(ReportSurfacePage, { search: "" }),
      createElement(AssessmentSurfacePage, { search: "" }),
      createElement(TlsSurfacePage, { search: "" }),
      createElement(DomainManagedRecordsPage, { domain: "example.invalid" }),
    ]) {
      expect(renderToStaticMarkup(element)).toMatch(/<h1\b/u);
    }

    const unboundSpf = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: "example.invalid",
        state: { status: "unbound", message: "Hosted SPF publication is unavailable" },
      }),
    );
    expect(unboundSpf).toContain('data-hosted-spf-status="unbound"');
    expect(unboundSpf).toContain('role="status"');
    expect(unboundSpf).not.toContain('role="alert"');
  });

  it("renders TLS policy failures in UTC and diagnostics unavailable disclosures", () => {
    const tlsMarkup = renderToStaticMarkup(
      createElement(TlsPolicyEffectiveness, {
        domain: "example.invalid",
        data: {
          policyDomain: "example.invalid",
          evidenceAvailability: "available",
          servedPolicies: [
            {
              policyId: "SeedTestingA",
              mode: "testing",
              publishedAt: "2026-08-20T00:00:00.000Z",
              maxAge: 86400,
            },
          ],
          periods: [
            {
              reportId: 1,
              reporter: "Synthetic Receiver",
              periodStart: 1787529600,
              periodEnd: 1787616000,
              policyType: "sts",
              successfulSessions: 10,
              failedSessions: 2,
              attribution: "available",
              candidatePolicies: [{ policyId: "SeedTestingA", mode: "testing" }],
            },
          ],
          failures: [
            {
              resultType: "sts-policy-fetch-error",
              failedSessions: 2,
              category: "mta-sts-policy",
            },
          ],
          failureSummary: {
            policyAttributable: 2,
            deliveryPath: 0,
            unrelatedPolicy: 0,
            unknown: 0,
          },
          testingToEnforce: {
            state: "not-ready",
            policyId: "SeedTestingA",
            reasons: ["MTA-STS policy failures were reported."],
          },
        },
      }),
    );
    expect(tlsMarkup).toContain("sts-policy-fetch-error");
    expect(tlsMarkup).toContain("MTA-STS policy-attributable");
    expect(tlsMarkup).toContain("UTC");

    const diagMarkup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          authorizationBootstrapOpen: false,
          window: {
            days: 30,
            from: "2026-07-25T00:00:00.000Z",
            to: "2026-08-24T00:00:00.000Z",
          },
          totals: {
            tenantAttributedReceivedPayloads: 10,
            payloadsWithAcceptedReportChildren: 8,
            payloadAcceptanceRate: 80,
            activeUnresolvedPayloads: { currentWindow: 2, previousWindow: 1 },
            acceptedReportChildren: 8,
            resolvedClassificationRecords: 2,
          },
          activeUnresolvedByProvenance: {
            "campaign-operator": 0,
            "structurally-invalid-non-report": 1,
            "standards-shaped-parser-routing-gap": 1,
            unavailable: 0,
          },
          lifecycleAnnotations: {
            deduplicatedPayloads: 0,
            deadLetteredPayloads: 0,
            externalDependencyFailurePayloads: 0,
          },
          retainedPayloadClasses: {
            standardsShapedNoStoredChild: 1,
            acceptedChildLifecycleHistory: 0,
            explicitHardeningRejections: 0,
            attachmentFreeOrNonReport: 1,
            opaqueRetryOrUnavailable: 0,
          },
          pipelineAlertHistory: [],
          unavailable: {
            analyticsEngine: "Analytics Engine query binding is not configured.",
          },
          throughput: { byReporter: [], byDomain: [] },
        },
      }),
    );
    expect(diagMarkup).toContain('data-stat-tone="warn"');
    expect(diagMarkup).toContain('data-diagnostics-unavailable="true"');
    expect(diagMarkup).toContain("Analytics Engine query binding is not configured.");
  });

  it("applies scripts/demo/seed.sql cleanly and idempotently with current schema semantics", () => {
    const database = new DatabaseSync(":memory:");
    const migrationsDir = join(repositoryRoot, "migrations");
    const demoSeed = readFileSync(join(repositoryRoot, "scripts/demo/seed.sql"), "utf8");
    try {
      for (const file of readdirSync(migrationsDir)
        .filter((name) => name.endsWith(".sql"))
        .sort()) {
        database.exec(readFileSync(join(migrationsDir, file), "utf8"));
      }
      database.exec(demoSeed);
      database.exec(demoSeed);

      expect(
        database.prepare("SELECT score, grade FROM assessment_run WHERE id = 288000003").get(),
      ).toEqual({ score: 92, grade: "A" });
      expect(
        database
          .prepare("SELECT check_id FROM assessment_finding WHERE assessment_run_id = 288000003")
          .get(),
      ).toEqual({ check_id: "dmarc-policy" });
      const policy = database
        .prepare("SELECT policy_id, published_at FROM mta_sts_policy WHERE tenant_id = 'demo'")
        .get();
      const version = database
        .prepare(
          "SELECT policy_id, published_at FROM mta_sts_policy_version WHERE tenant_id = 'demo'",
        )
        .get();
      expect(policy).toEqual({
        policy_id: "DemoTesting001",
        published_at: version.published_at,
      });
      const tlsPolicy = database
        .prepare("SELECT report_id FROM tlsrpt_policy WHERE id = 288000004")
        .get();
      expect(
        database.prepare("SELECT report_type FROM report WHERE id = ?").get(tlsPolicy.report_id),
      ).toEqual({ report_type: "tlsrpt" });
      expect(
        database
          .prepare("SELECT rule_type, config_json FROM alert_rule WHERE id = 288000005")
          .get(),
      ).toMatchObject({ rule_type: "new-sender" });
    } finally {
      database.close();
    }
  });
});
