import { describe, expect, it, vi } from "vitest";

import { AssessmentContextError, narrowAssessmentContext } from "../../src/assessment/context";
import type { Resolver } from "../../src/shared/resolver";

const resolver: Resolver = {
  query: vi.fn<Resolver["query"]>(),
};

describe("internal assessment context narrowing", () => {
  it("preserves the frozen public unknown seam while validating runtime inputs", () => {
    const fetcher = vi.fn<typeof fetch>();
    const context = narrowAssessmentContext({
      domain: "example.invalid",
      resolver,
      fetcher,
      now: 1_787_011_200_000,
      reportVolume: 12,
      intentionallyNonSending: false,
      dnssecExpiryWarningMs: 7 * 24 * 60 * 60 * 1000,
      certificateExpiryWarningMs: 30 * 24 * 60 * 60 * 1000,
      knownDkimSelectors: ["selector-a"],
      dkimSelectorObservations: [
        {
          domain: "example.invalid",
          selector: "selector-b",
          sourceIp: "192.0.2.1",
          firstSeen: 1,
          lastSeen: 2,
        },
      ],
      observedSourceIps: ["192.0.2.1", "2001:db8::1"],
      observedSourceIpsComplete: true,
      reportingDomain: "reports.example.invalid",
      publicSuffixIndex: {
        ruleCount: 1,
        organisationalDomain: () => "example.invalid",
      },
    });

    expect(context).toMatchObject({
      domain: "example.invalid",
      resolver,
      fetcher,
      now: 1_787_011_200_000,
      reportVolume: 12,
      intentionallyNonSending: false,
      knownDkimSelectors: ["selector-a", "selector-b"],
      reportingDomain: "reports.example.invalid",
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(context.knownDkimSelectors).toEqual(["selector-a", "selector-b"]);
    expect(Object.isFrozen(context.knownDkimSelectors)).toBe(true);
    expect(Object.isFrozen(context.dkimSelectorObservations)).toBe(true);
    expect(Object.isFrozen(context.dkimSelectorObservations?.[0])).toBe(true);
    expect(context.observedSourceIps).toEqual(["192.0.2.1", "2001:db8::1"]);
    expect(context.observedSourceIpsComplete).toBe(true);
    expect(Object.isFrozen(context.observedSourceIps)).toBe(true);
    expect(context.publicSuffixIndex?.ruleCount).toBe(1);
  });

  it.each([
    null,
    {},
    { domain: "", resolver },
    { domain: "example.invalid", resolver: {} },
    { domain: "example.invalid", resolver, reportVolume: -1 },
    { domain: "example.invalid", resolver, now: Number.NaN },
    { domain: "example.invalid", resolver, knownDkimSelectors: [""] },
    {
      domain: "example.invalid",
      resolver,
      dkimSelectorObservations: [
        {
          domain: "example.invalid",
          selector: "selector-a",
          sourceIp: "192.0.2.1",
          firstSeen: 2,
          lastSeen: 1,
        },
      ],
    },
    { domain: "example.invalid", resolver, observedSourceIps: ["192.0.2.999"] },
    { domain: "example.invalid", resolver, observedSourceIpsComplete: "yes" },
    {
      domain: "example.invalid",
      resolver,
      publicSuffixIndex: { ruleCount: 0, organisationalDomain: () => null },
    },
  ])("rejects malformed runtime context %#", (value) => {
    expect(() => narrowAssessmentContext(value)).toThrow(AssessmentContextError);
  });
});
