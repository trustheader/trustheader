import { describe, expect, it } from "vitest";

import {
  normalizeMonitoredDomain,
  reportAddressFor,
  requiredRecordsFor,
  requiresExternalAuthorization,
  summarizeVerification,
  verifyRecord,
} from "../../src/domains/records";

const TOKEN = "a".repeat(48);
const REPORTING = "reports.example.invalid";

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no item at index ${String(index)}`);
  return item;
}

describe("monitored domain normalisation", () => {
  it("lowercases and strips a trailing dot", () => {
    expect(normalizeMonitoredDomain(" Example.Invalid. ")).toBe("example.invalid");
  });

  it.each(["", "nodot", "-bad.invalid", "a".repeat(64) + ".invalid"])("rejects %j", (value) => {
    expect(normalizeMonitoredDomain(value)).toBeNull();
  });
});

describe("external authorization requirement", () => {
  it("is not required when the reporting domain sits beneath the monitored domain", () => {
    expect(requiresExternalAuthorization("example.invalid", "reports.example.invalid")).toBe(false);
  });

  it("is not required when they are the same domain", () => {
    expect(requiresExternalAuthorization("reports.example.invalid", REPORTING)).toBe(false);
  });

  it("is required for an unrelated domain", () => {
    expect(requiresExternalAuthorization("other.invalid", REPORTING)).toBe(true);
  });

  it("is required for a lookalike suffix that is not a label boundary", () => {
    expect(requiresExternalAuthorization("ample.invalid", "reports.example.invalid")).toBe(true);
  });
});

describe("required records", () => {
  it("emits only the policy record for an internal reporting domain", () => {
    const records = requiredRecordsFor("example.invalid", "central", TOKEN, REPORTING);
    expect(records).toHaveLength(1);
    expect(nth(records, 0)).toMatchObject({
      kind: "dmarc-policy",
      name: "_dmarc.example.invalid",
      type: "TXT",
      publishedBy: "customer",
      value: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
    });
  });

  it("adds a platform-published authorization record for an external domain", () => {
    const records = requiredRecordsFor("other.invalid", "central", TOKEN, REPORTING);
    expect(records).toHaveLength(2);
    expect(nth(records, 1)).toMatchObject({
      kind: "external-authorization",
      name: `other.invalid._report._dmarc.${REPORTING}`,
      value: "v=DMARC1;",
      publishedBy: "platform",
    });
  });

  it("never requires an authorization record in per-zone mode", () => {
    const records = requiredRecordsFor("other.invalid", "per-zone", TOKEN, REPORTING);
    expect(records).toHaveLength(1);
    expect(reportAddressFor("other.invalid", "per-zone", TOKEN, REPORTING)).toBe(
      "dmarc@other.invalid",
    );
  });
});

describe("record verification", () => {
  const required = requiredRecordsFor("other.invalid", "central", TOKEN, REPORTING);
  const policy = nth(required, 0);
  const authorization = nth(required, 1);

  it("reports a published policy record when the rua names the expected address", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [`v=DMARC1; p=quarantine; rua=mailto:${TOKEN}@${REPORTING}`],
      unresolved: false,
    });
    expect(result.status).toBe("published");
    expect(result.detail).toBeNull();
  });

  it("accepts the expected address alongside another rua destination", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [
        `v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid,mailto:${TOKEN}@${REPORTING}`,
      ],
      unresolved: false,
    });
    expect(result.status).toBe("published");
  });

  it("reports a mismatch, not a pass, when a DMARC record omits the address", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: ["v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid"],
      unresolved: false,
    });
    expect(result.status).toBe("mismatch");
    expect(result.detail).toContain("rua");
  });

  it("refuses to suggest a merge when more than one DMARC record is published", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [
        "v=DMARC1; p=reject; rua=mailto:one@other.invalid",
        "v=DMARC1; p=none; rua=mailto:two@other.invalid",
      ],
      unresolved: false,
    });
    expect(result.status).toBe("mismatch");
    expect(result.suggestedValue).toBeNull();
    expect(result.detail).toContain("discard");
  });

  it.each(["p=sideways", "p=none; malformed"])(
    "flags invalid syntax (%s) even with the expected rua",
    (tags) => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; ${tags}; rua=mailto:${TOKEN}@${REPORTING}`],
        unresolved: false,
      });
      expect(result).toMatchObject({ status: "mismatch", suggestedValue: null });
      expect(result.detail).toContain("may still send reports");
    },
  );

  it("reports missing when the name holds no DMARC record", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [],
      unresolved: false,
    });
    expect(result.status).toBe("missing");
  });

  it("reports unverifiable rather than missing when the lookup did not complete", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [],
      unresolved: true,
    });
    expect(result.status).toBe("unverifiable");
  });

  it("ignores an obsolete report-size suffix when comparing the rua", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}!10m`],
      unresolved: false,
    });
    expect(result.status).toBe("published");
  });

  it("accepts a bare v=DMARC1 authorization record", () => {
    const result = verifyRecord(authorization, {
      name: authorization.name,
      records: ["v=DMARC1;"],
      unresolved: false,
    });
    expect(result.status).toBe("published");
  });

  it("has no suggestion for a published, missing or unverifiable record, or for authorization", () => {
    const published = verifyRecord(policy, {
      name: policy.name,
      records: [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
      unresolved: false,
    });
    const missing = verifyRecord(policy, {
      name: policy.name,
      records: [],
      unresolved: false,
    });
    const unverifiable = verifyRecord(policy, {
      name: policy.name,
      records: [],
      unresolved: true,
    });
    const authorizationResult = verifyRecord(authorization, {
      name: authorization.name,
      records: ["v=DMARC1;"],
      unresolved: false,
    });
    expect(published.suggestedValue).toBeNull();
    expect(missing.suggestedValue).toBeNull();
    expect(unverifiable.suggestedValue).toBeNull();
    expect(authorizationResult.suggestedValue).toBeNull();
  });

  it("produces no suggestion when the mismatch check itself finds our address already present", () => {
    const result = verifyRecord(policy, {
      name: policy.name,
      records: [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
      unresolved: false,
    });
    expect(result.status).toBe("published");
    expect(result.suggestedValue).toBeNull();
  });

  describe("merged suggestion", () => {
    it("never weakens an existing p=reject policy", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; p=reject; rua=mailto:existing@reports.invalid`],
        unresolved: false,
      });
      expect(result.status).toBe("mismatch");
      expect(result.suggestedValue).toBe(
        `v=DMARC1; p=reject; rua=mailto:existing@reports.invalid,mailto:${TOKEN}@${REPORTING}`,
      );
    });

    it("never weakens an existing p=quarantine policy", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; p=quarantine; rua=mailto:existing@reports.invalid`],
        unresolved: false,
      });
      expect(result.suggestedValue).toContain("p=quarantine");
      expect(result.suggestedValue).not.toContain("p=none");
    });

    it("carries ruf and fo through verbatim", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [
          `v=DMARC1; p=reject; rua=mailto:existing@reports.invalid; ruf=mailto:forensics@reports.invalid; fo=1:d`,
        ],
        unresolved: false,
      });
      expect(result.suggestedValue).toContain("ruf=mailto:forensics@reports.invalid");
      expect(result.suggestedValue).toContain("fo=1:d");
    });

    it("preserves an unrecognised tag untouched", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; p=reject; rua=mailto:existing@reports.invalid; zzz=custom-value`],
        unresolved: false,
      });
      expect(result.suggestedValue).toContain("zzz=custom-value");
    });

    it("preserves unknown future tag spelling, value and spacing verbatim", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [
          `v=DMARC1; p=reject; FuTuRe = opaque value  ; rua=mailto:existing@reports.invalid`,
        ],
        unresolved: false,
      });

      expect(result.suggestedValue).toContain("FuTuRe = opaque value  ;");
    });

    it.each(["fo=0", "fo=1", "fo=d", "fo=s", "fo=d:0:s", "fo=1:s:d"])(
      "preserves configured failure reporting option %s",
      (fo) => {
        const result = verifyRecord(policy, {
          name: policy.name,
          records: [
            `v=DMARC1; p=reject; rua=mailto:existing@reports.invalid; ruf=mailto:failure@reports.invalid; ${fo}`,
          ],
          unresolved: false,
        });

        expect(result.suggestedValue).toContain(fo);
        expect(result.suggestedValue).not.toContain(`ruf=mailto:${TOKEN}@${REPORTING}`);
      },
    );

    it("appends our address to the existing rua list rather than replacing it", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; p=reject; rua=mailto:one@reports.invalid,mailto:two@reports.invalid`],
        unresolved: false,
      });
      expect(result.suggestedValue).toBe(
        `v=DMARC1; p=reject; rua=mailto:one@reports.invalid,mailto:two@reports.invalid,mailto:${TOKEN}@${REPORTING}`,
      );
    });

    it("preserves tag order with v=DMARC1 kept first", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; adkim=s; p=reject; rua=mailto:existing@reports.invalid; sp=reject`],
        unresolved: false,
      });
      const value = result.suggestedValue;
      expect(value).not.toBeNull();
      const nonNullValue: string = value ?? "";
      const order = nonNullValue.split(";").map((tag) => tag.trim().split("=")[0]);
      expect(order).toEqual(["v", "adkim", "p", "rua", "sp"]);
    });

    it("supplies p=none only when the observed record has no p tag at all", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [`v=DMARC1; rua=mailto:existing@reports.invalid`],
        unresolved: false,
      });
      expect(result.suggestedValue).toContain("p=none");
    });

    it("is null when the observed record cannot be matched as v=DMARC1 at all", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: [],
        unresolved: false,
      });
      expect(result.status).toBe("missing");
      expect(result.suggestedValue).toBeNull();
    });

    it("does not merge a syntactically invalid record into a publishable suggestion", () => {
      const result = verifyRecord(policy, {
        name: policy.name,
        records: ["v=DMARC1; p=sideways; rua=mailto:existing@reports.invalid"],
        unresolved: false,
      });

      expect(result.status).toBe("mismatch");
      expect(result.suggestedValue).toBeNull();
      expect(result.detail).toContain("cannot be merged safely");
    });
  });
});

describe("verification summary", () => {
  const required = requiredRecordsFor("other.invalid", "central", TOKEN, REPORTING);
  const at = "2026-08-18T00:00:00.000Z";

  it("is verified only when every record is published", () => {
    const summary = summarizeVerification(
      required,
      required.map((record) => ({
        kind: record.kind,
        name: record.name,
        expected: record.value,
        observed: [record.value],
        status: "published" as const,
        detail: null,
        suggestedValue: null,
      })),
      at,
    );
    expect(summary.status).toBe("verified");
    expect(summary.missingRecords).toHaveLength(0);
  });

  it("names the exact absent record when one is missing", () => {
    const summary = summarizeVerification(
      required,
      [
        {
          kind: "dmarc-policy" as const,
          name: nth(required, 0).name,
          expected: nth(required, 0).value,
          observed: [],
          status: "missing" as const,
          detail: "absent",
          suggestedValue: null,
        },
        {
          kind: "external-authorization" as const,
          name: nth(required, 1).name,
          expected: nth(required, 1).value,
          observed: ["v=DMARC1;"],
          status: "published" as const,
          detail: null,
          suggestedValue: null,
        },
      ],
      at,
    );
    expect(summary.status).toBe("incomplete");
    expect(summary.missingRecords).toHaveLength(1);
    expect(nth(summary.missingRecords, 0).name).toBe(nth(required, 0).name);
  });

  it("never lists an unverifiable record as one still to publish", () => {
    const summary = summarizeVerification(
      required,
      required.map((record) => ({
        kind: record.kind,
        name: record.name,
        expected: record.value,
        observed: [],
        status: "unverifiable" as const,
        detail: "lookup failed",
        suggestedValue: null,
      })),
      at,
    );
    expect(summary.missingRecords).toEqual([]);
  });

  it("lists a mismatched record as one still to publish, carrying the merged suggestion", () => {
    const summary = summarizeVerification(
      required,
      [
        {
          kind: "dmarc-policy" as const,
          name: nth(required, 0).name,
          expected: nth(required, 0).value,
          observed: ["v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid"],
          status: "mismatch" as const,
          detail: "wrong rua",
          suggestedValue:
            "v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid,mailto:merged@example.invalid",
        },
        {
          kind: "external-authorization" as const,
          name: nth(required, 1).name,
          expected: nth(required, 1).value,
          observed: ["v=DMARC1;"],
          status: "published" as const,
          detail: null,
          suggestedValue: null,
        },
      ],
      at,
    );
    expect(summary.missingRecords.map((item) => item.name)).toEqual([nth(required, 0).name]);
    expect(nth(summary.missingRecords, 0).value).toBe(
      "v=DMARC1; p=none; rua=mailto:elsewhere@other.invalid,mailto:merged@example.invalid",
    );
  });

  it("falls back to the plain required value when a mismatch carries no suggestion", () => {
    const summary = summarizeVerification(
      required,
      [
        {
          kind: "dmarc-policy" as const,
          name: nth(required, 0).name,
          expected: nth(required, 0).value,
          observed: [],
          status: "mismatch" as const,
          detail: "unparseable",
          suggestedValue: null,
        },
        {
          kind: "external-authorization" as const,
          name: nth(required, 1).name,
          expected: nth(required, 1).value,
          observed: ["v=DMARC1;"],
          status: "published" as const,
          detail: null,
          suggestedValue: null,
        },
      ],
      at,
    );
    expect(nth(summary.missingRecords, 0).value).toBe(nth(required, 0).value);
  });

  it("is unverifiable, not incomplete, when nothing failed but a lookup did not complete", () => {
    const summary = summarizeVerification(
      required,
      required.map((record) => ({
        kind: record.kind,
        name: record.name,
        expected: record.value,
        observed: [],
        status: "unverifiable" as const,
        detail: "lookup failed",
        suggestedValue: null,
      })),
      at,
    );
    expect(summary.status).toBe("unverifiable");
  });
});
