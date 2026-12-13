import { describe, expect, it } from "vitest";

import {
  buildDomainPolicyRecommendation,
  type DomainPolicyRecommendationInput,
} from "../../../src/features/recommendations";

describe("domain policy recommendations", () => {
  it("carries the parsed-row availability without collapsing retention into no reports", () => {
    expect(
      buildDomainPolicyRecommendation(input({ evidenceAvailability: "retention-expired" })),
    ).toMatchObject({ evidenceAvailability: "retention-expired" });
    expect(
      buildDomainPolicyRecommendation(
        input({ observedMessageCount: null, evidenceAvailability: "never-received" }),
      ),
    ).toMatchObject({ evidenceAvailability: "never-received" });
  });

  it("groups the complete non-sending hardening set as one recommendation", () => {
    const result = buildDomainPolicyRecommendation(
      input({ intentionallyNonSending: true, observedMessageCount: 0 }),
    );

    expect(result).toMatchObject({
      policyDomain: "example.invalid",
      complete: true,
      group: {
        kind: "non-sending-hardening",
        records: [
          {
            id: "mx-null",
            name: "example.invalid",
            type: "MX",
            recommendedValue: "0 .",
            diff: { action: "add", recommendedValue: "0 ." },
          },
          {
            id: "spf",
            name: "example.invalid",
            type: "TXT",
            recommendedValue: "v=spf1 -all",
            diff: { action: "add", recommendedValue: "v=spf1 -all" },
          },
          {
            id: "dmarc",
            name: "_dmarc.example.invalid",
            type: "TXT",
            recommendedValue: "v=DMARC1; p=reject; sp=reject; np=reject",
            diff: {
              action: "add",
              recommendedValue: "v=DMARC1; p=reject; sp=reject; np=reject",
            },
          },
        ],
      },
    });
    expect(result.group.reason).not.toBe("");
    expect(result.group.risk.detail).not.toBe("");
    for (const record of result.group.records) {
      expect(record.reason).not.toBe("");
      expect(record.risk.detail).not.toBe("");
      expect(record.diff.detail).not.toBe("");
    }
  });

  it("recommends a complete sending-domain DMARC and SPF record set from evidence", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        currentSnapshot: {
          domain: "example.invalid",
          records: [
            present(
              "dmarc",
              "_dmarc.example.invalid",
              "TXT",
              "v=DMARC1; p=none; rua=mailto:reports@example.invalid; adkim=s; zzz=keep",
            ),
            present(
              "spf",
              "example.invalid",
              "TXT",
              "v=spf1 include:_spf-old.example.invalid -all",
            ),
          ],
        },
      }),
    );

    expect(result).toMatchObject({
      complete: true,
      group: {
        kind: "sending-record-set",
        records: [
          {
            id: "dmarc",
            recommendedValue:
              "v=DMARC1; p=quarantine; sp=quarantine; np=reject; t=n; rua=mailto:reports@example.invalid; adkim=s; zzz=keep",
            diff: { action: "replace" },
          },
          {
            id: "spf",
            recommendedValue: "v=spf1 include:_spf.example.invalid -all",
            diff: { action: "replace" },
          },
        ],
      },
    });
    expect(result.group.records[0]?.reason).toContain("Readiness evidence");
    expect(result.group.records[0]?.risk.level).toBe("high");
    expect(result.group.records[1]?.reason).toContain("Stored platform evidence");
  });

  it("preserves legacy DMARC reporting tags while removing pct", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        currentSnapshot: {
          domain: "example.invalid",
          records: [
            present(
              "dmarc",
              "_dmarc.example.invalid",
              "TXT",
              "v=DMARC1; p=none; pct=25; rf=afrf; ri=3600; rua=mailto:reports@example.invalid",
            ),
            absent("spf", "example.invalid", "TXT"),
          ],
        },
      }),
    );

    const dmarc = result.group.records[0]?.recommendedValue;
    expect(dmarc).not.toContain("rf=");
    expect(dmarc).not.toContain("ri=");
    expect(dmarc).not.toContain("pct=");
    expect(dmarc).toContain("t=n");
    expect(dmarc).not.toContain("t=y");
  });

  it("replaces DMARC test mode with production mode", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        currentSnapshot: {
          domain: "example.invalid",
          records: [
            present(
              "dmarc",
              "_dmarc.example.invalid",
              "TXT",
              "v=DMARC1; p=none; t=y; rua=mailto:reports@example.invalid",
            ),
            absent("spf", "example.invalid", "TXT"),
          ],
        },
      }),
    );

    const dmarc = result.group.records[0]?.recommendedValue;
    expect(dmarc).toContain("t=n");
    expect(dmarc).not.toContain("t=y");
  });

  it("preserves unavailable and skipped evidence instead of guessing records", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        intentionallyNonSending: null,
        observedMessageCount: null,
        currentSnapshot: null,
        dmarc: {
          state: "skipped",
          policy: null,
          existingSubdomainPolicy: null,
          nonExistentSubdomainPolicy: null,
          detail: "The policy assessment was skipped.",
        },
        spf: {
          state: "unavailable",
          recommendedRecord: null,
          detail: "Stored platform evidence is unavailable.",
        },
      }),
    );

    expect(result).toMatchObject({
      complete: false,
      group: {
        kind: "evidence-unavailable",
        records: [
          {
            id: "dmarc",
            recommendedValue: null,
            diff: { action: "unavailable" },
          },
          {
            id: "spf",
            recommendedValue: null,
            diff: { action: "unavailable" },
          },
        ],
      },
    });
    expect(result.group.records).toHaveLength(2);
    expect(result.group.records.some(({ id }) => id === "mx-null")).toBe(false);
    expect(result.group.records.every(({ recommendedValue }) => recommendedValue === null)).toBe(
      true,
    );
  });

  it("rejects a DNS snapshot from a different policy domain", () => {
    const foreignSnapshot = {
      domain: "other.invalid",
      records: [absent("spf", "other.invalid", "TXT")],
    };

    expect(() =>
      buildDomainPolicyRecommendation(input({ currentSnapshot: foreignSnapshot })),
    ).toThrow("Recommendation snapshot crossed its policy-domain boundary.");
  });

  it("withholds a DMARC replacement when the current record is unresolved", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        currentSnapshot: {
          domain: "example.invalid",
          records: [
            unresolved("dmarc", "_dmarc.example.invalid", "TXT"),
            absent("spf", "example.invalid", "TXT"),
          ],
        },
      }),
    );

    expect(result.complete).toBe(false);
    expect(result.group.records[0]).toMatchObject({
      id: "dmarc",
      current: { state: "unresolved" },
      recommendedValue: null,
      diff: { action: "unavailable" },
    });
  });

  it("marks exact current values as keep with an explicit diff", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        intentionallyNonSending: true,
        observedMessageCount: 0,
        currentSnapshot: {
          domain: "example.invalid",
          records: [
            present("mx", "example.invalid", "MX", "."),
            present("spf", "example.invalid", "TXT", "v=spf1 -all"),
            present(
              "dmarc",
              "_dmarc.example.invalid",
              "TXT",
              "v=DMARC1; p=reject; sp=reject; np=reject",
            ),
          ],
        },
      }),
    );

    for (const record of result.group.records) {
      expect(record.diff).toMatchObject({
        action: "keep",
        currentValues: [record.recommendedValue],
        recommendedValue: record.recommendedValue,
      });
    }
  });

  it("composes an MX preference and exchange before comparing the current value", () => {
    const result = buildDomainPolicyRecommendation(
      input({
        intentionallyNonSending: true,
        observedMessageCount: 0,
        currentSnapshot: {
          domain: "example.invalid",
          records: [
            present("mx", "example.invalid", "MX", "."),
            present("spf", "example.invalid", "TXT", "v=spf1 -all"),
            present(
              "dmarc",
              "_dmarc.example.invalid",
              "TXT",
              "v=DMARC1; p=reject; sp=reject; np=reject",
            ),
          ],
        },
      }),
    );

    expect(result.group.records[0]).toMatchObject({
      id: "mx-null",
      current: { state: "present", values: ["0 ."] },
      diff: { action: "keep" },
    });
  });

  it("withholds no-mail hardening when observed volume contradicts the designation", () => {
    const result = buildDomainPolicyRecommendation(
      input({ intentionallyNonSending: true, observedMessageCount: 1 }),
    );

    expect(result).toMatchObject({
      complete: false,
      group: {
        kind: "evidence-unavailable",
        risk: { level: "critical" },
      },
    });
    expect(result.group.records.some(({ id }) => id === "mx-null")).toBe(false);
    expect(result.group.records.every(({ recommendedValue }) => recommendedValue === null)).toBe(
      true,
    );
  });
});

function input(
  overrides: Partial<DomainPolicyRecommendationInput> = {},
): DomainPolicyRecommendationInput {
  return {
    policyDomain: "example.invalid",
    intentionallyNonSending: false,
    observedMessageCount: 42,
    currentSnapshot: {
      domain: "example.invalid",
      records: [
        absent("mx", "example.invalid", "MX"),
        absent("spf", "example.invalid", "TXT"),
        absent("dmarc", "_dmarc.example.invalid", "TXT"),
      ],
    },
    dmarc: {
      state: "available",
      policy: "quarantine",
      existingSubdomainPolicy: "quarantine",
      nonExistentSubdomainPolicy: "reject",
      detail: "Readiness evidence supports the recommended policy.",
    },
    spf: {
      state: "available",
      recommendedRecord: "v=spf1 include:_spf.example.invalid -all",
      detail: "Stored platform evidence determines the authorised include.",
    },
    ...overrides,
  };
}

function absent(
  recordKind: "dmarc" | "spf" | "mx",
  lookupName: string,
  recordType: "TXT" | "MX",
): NonNullable<DomainPolicyRecommendationInput["currentSnapshot"]>["records"][number] {
  return {
    recordKind,
    lookupName,
    recordType,
    state: "absent",
    value: null,
    preference: null,
  };
}

function present(
  recordKind: "dmarc" | "spf" | "mx",
  lookupName: string,
  recordType: "TXT" | "MX",
  value: string,
): NonNullable<DomainPolicyRecommendationInput["currentSnapshot"]>["records"][number] {
  return {
    recordKind,
    lookupName,
    recordType,
    state: "present",
    value,
    preference: recordType === "MX" ? 0 : null,
  };
}

function unresolved(
  recordKind: "dmarc" | "spf" | "mx",
  lookupName: string,
  recordType: "TXT" | "MX",
): NonNullable<DomainPolicyRecommendationInput["currentSnapshot"]>["records"][number] {
  return {
    recordKind,
    lookupName,
    recordType,
    state: "unresolved",
    value: null,
    preference: null,
  };
}
