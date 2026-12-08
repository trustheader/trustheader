import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  ComplianceEvidenceView,
  downloadComplianceEvidencePack,
  loadComplianceEvidence,
} from "../../src/client/compliance.jsx";

const pack = {
  schemaVersion: "compliance-evidence.v1",
  chosenAt: "2026-08-24T19:30:00.000Z",
  generatedAt: "2026-08-24T19:30:00.000Z",
  sources: [
    {
      id: "pci-dss-v4.0.1",
      title: "Payment Card Industry Data Security Standard v4.0.1",
      url: "https://www.pcisecuritystandards.org/document_library/?category=pcidss&document=pci_dss",
      checkedAt: "2026-08-24",
    },
  ],
  mappings: [
    {
      id: "pci-dss-5.4.1",
      framework: "PCI DSS v4.0.1",
      requirement: "5.4.1",
      basis: "supported",
      applicability: "not-assessable",
      statement: "Email-authentication evidence supports, but does not establish, this control.",
      sourceId: "pci-dss-v4.0.1",
      evidenceStatus: "skipped",
      domains: [
        {
          policyDomain: "example.invalid",
          assessmentRunId: 41,
          assessedAt: "2026-08-24T18:01:00.000Z",
          evidenceStatus: "skipped",
          findings: [
            {
              checkId: "dmarc-policy",
              status: "skipped",
              severity: "warn",
              observed: null,
              expected: "Synthetic expected state.",
              detail: "Synthetic prerequisite unavailable.",
            },
          ],
        },
      ],
    },
  ],
  summary: {
    domains: 1,
    mappings: 1,
    mappingsWithPassingEvidence: 0,
    mappingsWithSkippedEvidence: 1,
  },
};

describe("compliance evidence client", () => {
  it("renders the chosen point, support boundary, and skipped evidence literally", () => {
    const markup = renderToStaticMarkup(createElement(ComplianceEvidenceView, { pack }));

    expect(markup).toContain('data-screen="compliance-evidence"');
    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Scrollable control mappings"');
    expect(markup).toContain("PCI DSS v4.0.1");
    expect(markup).toContain("Supported, not mandated");
    expect(markup).toContain("Skipped");
    expect(markup).toContain("2026-08-24T19:30:00.000Z");
    expect(markup).toContain("does not certify compliance");
    expect(markup).toContain("Control mapping");
    const domainRow = [...markup.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gu)].find((match) =>
      match[1].includes("example.invalid"),
    );
    expect(domainRow?.[1]).toContain("DMARC policy");
    expect(domainRow?.[1]).toContain("Synthetic prerequisite unavailable.");
    expect(markup).not.toContain("data-wave24-stub");
  });

  it("labels older evidence when the latest assessment attempt failed", () => {
    const stalePack = structuredClone(pack);
    stalePack.mappings[0].domains[0].latestAttemptFailedAt = "2026-08-24T19:01:00.000Z";
    const markup = renderToStaticMarkup(createElement(ComplianceEvidenceView, { pack: stalePack }));
    expect(markup).toContain("Latest assessment attempt failed");
    expect(markup).toContain('dateTime="2026-08-24T19:01:00.000Z"');
    expect(markup).toContain('dateTime="2026-08-24T18:01:00.000Z"');
  });

  it("puts the failing check, skipped reason and failed attempt on the affected domain row", () => {
    const withFailure = structuredClone(pack);
    const mapping = withFailure.mappings[0];
    const domain = mapping.domains[0];
    domain.policyDomain = "stale.invalid";
    domain.latestAttemptFailedAt = "2026-08-24T19:01:00.000Z";
    domain.evidenceStatus = "fail";
    domain.findings.push({
      ...domain.findings[0],
      checkId: "spf-record",
      status: "fail",
      detail: "No SPF record observed.",
    });
    mapping.domains.push({
      ...domain,
      policyDomain: "unassessed.invalid",
      assessmentRunId: null,
      assessedAt: null,
      evidenceStatus: "skipped",
      findings: [],
    });
    withFailure.summary.domains = 2;
    const markup = renderToStaticMarkup(
      createElement(ComplianceEvidenceView, { pack: withFailure }),
    );
    const rows = [...markup.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gu)].map((match) => match[1]);
    const stale = rows.find((row) => row.includes("stale.invalid"));
    const unassessed = rows.find((row) => row.includes("unassessed.invalid"));

    expect(stale, "expected a matrix row for the affected domain").toBeDefined();
    expect(stale).toContain("SPF record");
    expect(stale).toContain("No SPF record observed.");
    expect(stale).toContain("Synthetic prerequisite unavailable.");
    expect(stale).toContain('dateTime="2026-08-24T19:01:00.000Z"');
    expect(stale).toContain('dateTime="2026-08-24T18:01:00.000Z"');
    expect(unassessed).toContain("Not assessable");
    expect(unassessed).toContain("There was no scored assessment at the chosen point.");
    expect(unassessed).not.toContain("Checks passed");
  });

  it("requests the exact chosen point and rejects a partial envelope", async () => {
    const request = async (url, init) => {
      expect(url).toBe("/api/v1/compliance-evidence?at=2026-08-24T19%3A30%3A00.000Z");
      expect(init).toEqual({ headers: { accept: "application/json" } });
      return new Response(JSON.stringify({ status: "ok", data: pack }));
    };

    await expect(loadComplianceEvidence(pack.chosenAt, request)).resolves.toEqual(pack);
    await expect(
      loadComplianceEvidence(
        pack.chosenAt,
        async () => new Response(JSON.stringify({ data: pack })),
      ),
    ).rejects.toThrow("Compliance evidence is invalid.");
  });

  it("downloads the exact pack without rebuilding its evidence", () => {
    let blob;
    let link;
    class FakeBlob {
      constructor(parts, options) {
        this.parts = parts;
        this.type = options.type;
        blob = this;
      }
    }
    downloadComplianceEvidencePack(pack, {
      Blob: FakeBlob,
      URL: {
        createObjectURL(value) {
          expect(value).toBe(blob);
          return "blob:compliance-evidence";
        },
        revokeObjectURL() {},
      },
      document: {
        body: { appendChild() {} },
        createElement(tag) {
          expect(tag).toBe("a");
          link = { style: {}, click() {}, remove() {}, setAttribute() {} };
          return link;
        },
      },
      setTimeout(callback) {
        callback();
      },
    });

    expect(link.download).toBe("compliance-evidence-2026-08-24T19-30-00-000Z.json");
    expect(JSON.parse(blob.parts.join(""))).toEqual(pack);
    expect(blob.type).toBe("application/json;charset=utf-8");
  });
});
