import { describe, expect, it } from "vitest";

import registry, { assessmentRegistry, createAssessmentRegistry } from "../../src/assessment/index";
import { CHECK_CATEGORIES } from "../../src/assessment/registry";

const EXPECTED_PREREQUISITES = {
  "bimi-certificate": ["bimi-record-logo"],
  "bimi-record-logo": ["dmarc-policy"],
  "dkim-observed-selector-records": [],
  "dkim-selector-catalogue": [],
  "dmarc-external-destination": ["dmarc-policy"],
  "dmarc-organisational-domain": [],
  "dmarc-policy": [],
  "dnssec-algorithm": ["dnssec-records"],
  "dnssec-chain-broken": ["dnssec-records"],
  "dnssec-records": [],
  "hygiene-bulk-sender": ["spf-record", "dmarc-policy"],
  "mx-hygiene": [],
  "mx-null": ["mx-hygiene"],
  "tls-mta-sts": ["mx-hygiene"],
  "spf-address-space": ["spf-record", "spf-lookup-count"],
  "spf-lookup-count": ["spf-record"],
  "spf-policy-strength": ["spf-record"],
  "spf-record": [],
  "tls-dane": ["mx-hygiene", "dnssec-records"],
  "tls-reporting": [],
} as const;

describe("default assessment registry", () => {
  it("statically registers the frozen check IDs and prerequisite graph", () => {
    expect(
      Object.fromEntries(
        assessmentRegistry.plugins.map(({ check, prerequisites }) => [check.id, prerequisites]),
      ),
    ).toEqual(EXPECTED_PREREQUISITES);
  });

  it("exports one registry instance for all consumers", () => {
    expect(registry).toBe(assessmentRegistry);
  });

  it("does not advertise the optional blocklist check while its deployment seam is absent", () => {
    expect(assessmentRegistry.checks.map(({ id }) => id)).not.toContain("hygiene-blocklist");
  });

  it("registers the optional blocklist check only for a configured runtime", () => {
    const configured = createAssessmentRegistry({
      blocklistEnabled: true,
      hasBlocklistKeyBinding: true,
    });

    expect(configured.checks.map(({ id }) => id)).toContain("hygiene-blocklist");
    expect(
      createAssessmentRegistry({
        blocklistEnabled: true,
        hasBlocklistKeyBinding: false,
      }).checks.map(({ id }) => id),
    ).not.toContain("hygiene-blocklist");
  });

  it("has at least one implementation for every declared check category", () => {
    const implementedCategories = new Set(
      assessmentRegistry.checks.map(({ category }) => category),
    );

    expect([...CHECK_CATEGORIES].sort()).toEqual([...implementedCategories].sort());
  });
});
