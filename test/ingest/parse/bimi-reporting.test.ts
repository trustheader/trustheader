import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";
import { parseAggregateReport } from "../../../src/ingest/parse";

function fixture(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../fixtures/ingest/${name}`, import.meta.url)),
    "utf8",
  );
}

describe("draft-adams-bimi-reporting-11 projection", () => {
  it("projects assertion, evidence, and all four error categories from the RFC 9990 extension seam", () => {
    const result = parseAggregateReport(fixture("bimi-reporting-draft-11.xml"));

    expect(result.ok).toBe(true);
    expect(result.data?.bimiReporting).toEqual({
      status: "available",
      draftVersion: "draft-adams-bimi-reporting-11",
      namespace: "urn:example:bimi-reporting:draft-11",
      issues: [],
      domains: [
        {
          alignedDomain: "example.invalid",
          assertionDomain: "brand.example.invalid",
          assertions: [
            {
              selector: "default",
              logo: "https://assets.example.invalid/logo.svg",
              authorityEvidence: "https://assets.example.invalid/evidence.pem",
              evidence: {
                date: "Fri, 21 Aug 2026 10:00:00 +0000",
                issuer: "Synthetic issuer",
                type: "certificate",
                url: "https://assets.example.invalid/evidence.pem",
              },
              errors: [
                {
                  category: "assertion",
                  class: "temp",
                  type: "retrieval",
                  description: "Synthetic DNS timeout",
                  count: 2,
                },
                {
                  category: "evidence",
                  class: "perm",
                  type: "validation",
                  description: "Synthetic validation failure",
                  count: 3,
                },
                {
                  category: "indicator",
                  class: "perm",
                  type: "parsing",
                  description: null,
                  count: 4,
                },
                {
                  category: "undefined",
                  class: "temp",
                  type: null,
                  description: "Synthetic uncategorised outcome",
                  count: 1,
                },
              ],
            },
          ],
        },
      ],
    });
    expect(result.data?.records).toHaveLength(1);
    expect(result.data?.records[0]?.row).toMatchObject({ sourceIp: "192.0.2.1", count: 10 });
  });

  it("marks semantic BIMI errors malformed while preserving ordinary aggregate rows", () => {
    const result = parseAggregateReport(fixture("bimi-reporting-draft-11-malformed.xml"));

    expect(result.ok).toBe(true);
    expect(result.data?.bimiReporting?.status).toBe("malformed");
    expect(result.data?.bimiReporting?.issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("domain aligned"),
        expect.stringContaining("evidence-url"),
        expect.stringContaining("error class"),
        expect.stringContaining("positive integer"),
      ]),
    );
    expect(result.data?.records[0]?.row.sourceIp).toBe("192.0.2.2");
  });

  it("represents an ordinary report with no BIMI extension honestly as absent", () => {
    const result = parseAggregateReport(
      fixture("bimi-reporting-draft-11.xml").replace(/\s*<extension>[\s\S]*?<\/extension>/, ""),
    );

    expect(result.ok).toBe(true);
    expect(result.data?.bimiReporting).toBeUndefined();
  });

  it("keeps the mandatory DOCTYPE and entity rejection in front of BIMI extraction", () => {
    const result = parseAggregateReport(fixture("bimi-reporting-draft-11-entity.xml"));

    expect(result.ok).toBe(false);
    expect(result.data?.bimiReporting).toBeUndefined();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "xml-parse-error" })]),
    );
  });
});
