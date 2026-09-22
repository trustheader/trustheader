import { describe, expect, it } from "vitest";

import {
  coverageFromTreeWalk,
  mergeSubdomainObservations,
  type PolicyCoverage,
} from "../../../src/features/subdomains/model";

describe("subdomain inventory", () => {
  it("merges report and CT provenance without accepting an apex or unrelated name", () => {
    const coverage = new Map<string, PolicyCoverage>([
      ["mail.example.invalid", { status: "ancestor-policy", policyDomain: "example.invalid" }],
    ]);

    expect(
      mergeSubdomainObservations(
        "example.invalid",
        [
          {
            subdomain: "mail.example.invalid",
            provenance: "report",
            firstObservedAt: "2026-08-24T10:00:00Z",
            lastObservedAt: "2026-08-24T10:00:00Z",
          },
          {
            subdomain: "mail.example.invalid",
            provenance: "certificate-transparency",
            firstObservedAt: "2026-08-24T11:00:00Z",
            lastObservedAt: "2026-08-24T11:00:00Z",
          },
          {
            subdomain: "example.invalid",
            provenance: "report",
            firstObservedAt: "2026-08-24T12:00:00Z",
            lastObservedAt: "2026-08-24T12:00:00Z",
          },
          {
            subdomain: "outside.invalid",
            provenance: "report",
            firstObservedAt: "2026-08-24T12:00:00Z",
            lastObservedAt: "2026-08-24T12:00:00Z",
          },
        ],
        coverage,
      ),
    ).toEqual([
      {
        subdomain: "mail.example.invalid",
        provenance: ["report", "certificate-transparency"],
        firstObservedAt: "2026-08-24T10:00:00Z",
        lastObservedAt: "2026-08-24T11:00:00Z",
        coverage: {
          status: "ancestor-policy",
          policyDomain: "example.invalid",
        },
      },
    ]);
  });

  it("does not label partial or ambiguous DNS evidence as coverage", () => {
    expect(
      coverageFromTreeWalk({
        subjectDomain: "mail.example.invalid",
        queryNames: [],
        recordLocations: [],
        ambiguousDomains: [],
        failures: [
          {
            domain: "example.invalid",
            queryName: "_dmarc.example.invalid",
            reason: "dns-error",
          },
        ],
        conclusive: false,
        policyDomain: "example.invalid",
        policyRecord: null,
        organisationalDomain: "example.invalid",
        stoppedBy: "exhausted",
      }),
    ).toEqual({ status: "unverified", policyDomain: null });
  });
});
