import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { withWireTxt } from "../../../fixtures/dns/txt";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";
import recordCheck, {
  assessDmarcRecords,
  isBasicDmarcRecord,
  normalizeDomain,
  parseDmarcRecord,
  policyStrength,
  writeDmarcRecord,
  type DmarcFailureOption,
  type DmarcPolicy,
} from "../../../../src/assessment/checks/dmarc/record";

describe("DMARC record parsing", () => {
  it("writes and reads every RFC 9989 tag without adding failure reporting by default", () => {
    expect(writeDmarcRecord({ p: "none" })).toBe("v=DMARC1; p=none");

    const value = writeDmarcRecord({
      p: "reject",
      t: "n",
      psd: "u",
      np: "reject",
      sp: "quarantine",
      adkim: "s",
      aspf: "r",
      rua: ["mailto:aggregate@reports.example"],
      ruf: ["mailto:failure@reports.example"],
      fo: ["1", "d", "s"],
      unknownTags: [{ name: "future", value: "opaque value" }],
    });
    const parsed = parseDmarcRecord(value);

    expect(parsed.valid).toBe(true);
    expect(parsed.tags).toMatchObject({
      p: "reject",
      t: "n",
      psd: "u",
      np: "reject",
      sp: "quarantine",
      adkim: "s",
      aspf: "r",
      fo: ["1", "d", "s"],
    });
    expect(parsed.tags.rua?.map(({ uri }) => uri)).toEqual(["mailto:aggregate@reports.example"]);
    expect(parsed.tags.ruf?.map(({ uri }) => uri)).toEqual(["mailto:failure@reports.example"]);
    expect(parsed.unknownTags).toEqual({ future: "opaque value" });
  });

  it("writes configurable RFC 9989 fo values", () => {
    const value = writeDmarcRecord({
      p: "reject",
      ruf: ["mailto:failure@reports.example"],
      fo: ["0"],
    });

    expect(parseDmarcRecord(value).tags.fo).toEqual(["0"]);
  });

  it("rejects conflicting failure options and does not invent a ruf destination", () => {
    expect(() => writeDmarcRecord({ p: "reject", fo: ["0", "1"] })).toThrow(/failure options/u);
    expect(writeDmarcRecord({ p: "reject", fo: ["d"] })).not.toContain("ruf=");
  });

  it("rejects omitted p when no valid rua tag is published", () => {
    const parsed = parseDmarcRecord("v=DMARC1; adkim=s");

    expect(parsed.valid).toBe(false);
    expect(parsed.effectivePolicy).toBeNull();
  });

  it("accepts a case-insensitive v tag name but keeps the DMARC1 value case-sensitive", () => {
    expect(parseDmarcRecord("V=DMARC1; p=reject").valid).toBe(true);
    expect(parseDmarcRecord("v=dmarc1; p=reject").valid).toBe(false);
    expect(assessDmarcRecords(["V=DMARC1; p=reject"]).status).toBe("valid");
  });

  it("normalizes RFC 9989 literal values whose ABNF is case-insensitive", () => {
    const parsed = parseDmarcRecord(
      "V=DMARC1; P=REJECT; SP=QUARANTINE; NP=NONE; PSD=U; ADKIM=S; ASPF=R; T=N; RUF=mailto:failure@reports.example; FO=D:1",
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.tags).toMatchObject({
      p: "reject",
      sp: "quarantine",
      np: "none",
      psd: "u",
      adkim: "s",
      aspf: "r",
      t: "n",
      fo: ["d", "1"],
    });
  });
  it("parses every current-generation tag and the obsolete URI size syntax", () => {
    const parsed = parseDmarcRecord(
      "v=DMARC1; p=reject; sp=quarantine; np=none; psd=n; adkim=s; aspf=r; t=n; fo=1:d:s; rua=mailto:aggregate@reports.example!10m; ruf=mailto:failure@reports.example",
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.generation).toBe("current");
    expect(parsed.tags).toMatchObject({
      v: "DMARC1",
      p: "reject",
      sp: "quarantine",
      np: "none",
      psd: "n",
      adkim: "s",
      aspf: "r",
      pct: null,
      t: "n",
      fo: ["1", "d", "s"],
      rf: null,
      ri: null,
    });
    expect(parsed.tags.rua).toEqual([
      {
        raw: "mailto:aggregate@reports.example!10m",
        uri: "mailto:aggregate@reports.example",
        destinationDomain: "reports.example",
        legacySizeLimit: "10m",
      },
    ]);
    expect(parsed.warnings.join(" ")).toContain("obsolete report-size");
  });

  it("parses every legacy-only tag without treating it as current syntax", () => {
    const parsed = parseDmarcRecord(
      "v=DMARC1; p=quarantine; sp=reject; adkim=r; aspf=s; pct=25; fo=0:d; rua=mailto:aggregate@reports.example; ruf=mailto:failure@reports.example; rf=afrf; ri=3600",
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.generation).toBe("legacy");
    expect(parsed.tags.pct).toBe(25);
    expect(parsed.tags.rf).toEqual(["afrf"]);
    expect(parsed.tags.ri).toBe(3600);
    expect(parsed.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("pct tag is legacy"),
        expect.stringContaining("rf tag is legacy"),
        expect.stringContaining("ri tag is legacy"),
      ]),
    );
  });

  it("warns on mixed generations per RFC 9989 section 4.8 and fails malformed values", () => {
    const mixed = parseDmarcRecord(
      "v=DMARC1; p=reject; np=reject; pct=50; rua=mailto:a@reports.example",
    );
    const malformed = parseDmarcRecord(
      "p=reject; v=dmarc1; sp=invalid; pct=101; t=maybe; fo=0:1:d:d; rua=mailto:not-a-mailbox; ri=4294967296",
    );

    expect(mixed.generation).toBe("mixed");
    expect(mixed.valid).toBe(true);
    expect(mixed.warnings.join(" ")).toContain("mixes current-only and legacy-only tags");
    expect(malformed.valid).toBe(false);
    expect(malformed.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("first tag"),
        expect.stringContaining("sp has invalid policy"),
        expect.stringContaining("pct must be between"),
        expect.stringContaining("t has invalid value"),
        expect.stringContaining("fo contains invalid"),
        expect.stringContaining("mailto URI without a valid domain"),
        expect.stringContaining("ri must be between"),
      ]),
    );
  });

  it("distinguishes common records and applies the RFC 9989 p=none fallback only when valid rua is present", () => {
    const withRua = parseDmarcRecord("v=DMARC1; rua=mailto:aggregate@reports.example");
    const withoutRua = parseDmarcRecord("v=DMARC1; adkim=r");

    expect(withRua.generation).toBe("common");
    expect(withRua.valid).toBe(true);
    expect(withRua.effectivePolicy).toBe("none");
    expect(withoutRua.valid).toBe(false);
    expect(withoutRua.effectivePolicy).toBeNull();
  });

  it("calculates both existing and non-existent subdomain fallback chains", () => {
    const explicit = parseDmarcRecord(
      "v=DMARC1; p=reject; sp=quarantine; np=none; rua=mailto:a@reports.example",
    );
    const npFallsBackToSp = parseDmarcRecord(
      "v=DMARC1; p=reject; sp=quarantine; rua=mailto:a@reports.example",
    );
    const bothFallBackToP = parseDmarcRecord("v=DMARC1; p=reject; rua=mailto:a@reports.example");

    expect(explicit.existingSubdomainPolicy).toBe("quarantine");
    expect(explicit.nonExistentSubdomainPolicy).toBe("none");
    expect(npFallsBackToSp.nonExistentSubdomainPolicy).toBe("quarantine");
    expect(bothFallBackToP.existingSubdomainPolicy).toBe("reject");
    expect(bothFallBackToP.nonExistentSubdomainPolicy).toBe("reject");
  });

  it("assesses policy strength and reports absent aggregate reporting", () => {
    const none = assessDmarcRecords(["v=DMARC1; p=none"]);
    const quarantine = assessDmarcRecords(["v=DMARC1; p=quarantine; rua=mailto:a@reports.example"]);
    const reject = assessDmarcRecords(["v=DMARC1; p=reject; rua=mailto:a@reports.example"]);

    expect(policyStrength(none.records[0]?.effectivePolicy ?? null)).toBe(0);
    expect(policyStrength(quarantine.records[0]?.effectivePolicy ?? null)).toBe(1);
    expect(policyStrength(reject.records[0]?.effectivePolicy ?? null)).toBe(2);
    expect(none.findings.join(" ")).toContain("reporting and selector discovery");
  });

  it("flags multiple policy records instead of selecting one", () => {
    const assessment = assessDmarcRecords([
      "v=DMARC1; p=reject",
      "unrelated text",
      "v=DMARC1; p=none",
    ]);

    expect(assessment.status).toBe("multiple");
    expect(assessment.records).toHaveLength(2);
    expect(assessment.findings[0]).toContain("all are discarded");
  });

  it("requires an exact first version tag for authorization records", () => {
    expect(isBasicDmarcRecord("v=DMARC1;")).toBe(true);
    expect(isBasicDmarcRecord("v=DMARC1; rua=mailto:a@reports.example")).toBe(true);
    expect(isBasicDmarcRecord("p=none; v=DMARC1")).toBe(false);
    expect(isBasicDmarcRecord("v=dmarc1;")).toBe(false);
    expect(isBasicDmarcRecord("v=DMARC1;;")).toBe(false);
  });

  it("normalizes IDNs without accepting URL syntax as a DNS domain", () => {
    expect(normalizeDomain("BÜCHER.example.")).toBe("xn--bcher-kva.example");
    expect(normalizeDomain("user@host.example")).toBeNull();
    expect(normalizeDomain("host.example/path")).toBeNull();
  });
});

describe("DMARC policy check plugin", () => {
  it("uses the permanent check ID and canonical resolver", async () => {
    const fallback = resolverWith([]);
    const resolver = withWireTxt(fallback, "_dmarc.mail.example", [
      "v=DMARC1; p=reject; ",
      "sp=reject; np=reject; rua=mailto:a@reports.example",
    ]);

    const finding = await recordCheck.check.run({
      domain: "mail.example",
      resolver,
    });

    expect(recordCheck.check.id).toBe("dmarc-policy");
    expect(recordCheck.prerequisites).toEqual([]);
    expect(fallback.queries).toEqual([]);
    expect(finding.status).toBe("pass");
  });

  it("never passes when aggregate reporting is absent", async () => {
    const resolver = resolverWith(["v=DMARC1; p=reject; sp=reject"]);

    const finding = await recordCheck.check.run({
      domain: "mail.example",
      resolver,
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("reporting and selector discovery");
  });

  it("passes a strong common-generation policy but warns for current test mode", async () => {
    const common = await recordCheck.check.run({
      domain: "mail.example",
      resolver: resolverWith(["v=DMARC1; p=reject; sp=reject; rua=mailto:a@reports.example"]),
    });
    const testing = await recordCheck.check.run({
      domain: "mail.example",
      resolver: resolverWith([
        "v=DMARC1; p=reject; sp=reject; np=reject; t=y; rua=mailto:a@reports.example",
      ]),
    });

    expect(common.status).toBe("pass");
    expect(testing.status).toBe("warn");
    expect(testing.detail).toContain("test mode reduces");
  });

  it("does not penalise omission of failure reporting", async () => {
    const finding = await recordCheck.check.run({
      domain: "mail.example",
      resolver: resolverWith([
        "v=DMARC1; p=reject; sp=reject; rua=mailto:aggregate@reports.example",
      ]),
    });

    expect(finding.status).toBe("pass");
    expect(finding.detail).not.toContain("ruf");
    expect(finding.detail).not.toContain("failure report");
  });

  it("returns skipped for missing runtime inputs and error for inconclusive DNS", async () => {
    const skipped = await recordCheck.check.run(null);
    const errored = await recordCheck.check.run({
      domain: "mail.example",
      resolver: {
        query(): Promise<DnsResponse> {
          return Promise.resolve({
            transport: "json",
            resolver: "primary",
            message: { Status: 2, Answer: [] },
          });
        },
      },
    });

    expect(skipped.status).toBe("skipped");
    expect(errored.status).toBe("error");
    expect(errored.detail).not.toContain("No DMARC");

    const missing = await recordCheck.check.run({
      domain: "mail.example",
      resolver: resolverWith(["unrelated=txt"]),
    });
    expect(missing.status).toBe("fail");
    expect(missing.observed).toBe("0 DMARC records");
    expect(missing.detail).toContain("none starts with v=DMARC1");
  });
});

const KNOWN_DMARC_TAGS = new Set([
  "v",
  "p",
  "sp",
  "np",
  "psd",
  "adkim",
  "aspf",
  "pct",
  "t",
  "fo",
  "rua",
  "ruf",
  "rf",
  "ri",
]);

const policyArb = fc.constantFrom<DmarcPolicy>("none", "quarantine", "reject");
const alignArb = fc.constantFrom<"r" | "s">("r", "s");
const psdArb = fc.constantFrom<"y" | "n" | "u">("y", "n", "u");
const flagArb = fc.constantFrom<"y" | "n">("y", "n");
const foArb = fc.oneof(
  fc.shuffledSubarray<DmarcFailureOption>(["0", "d", "s"], { minLength: 1 }),
  fc.shuffledSubarray<DmarcFailureOption>(["1", "d", "s"], { minLength: 1 }),
);
const domainLabelArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const mailtoArb = fc
  .tuple(domainLabelArb, domainLabelArb)
  .map(([local, host]) => `mailto:${local}@${host}.example.test`);
const unknownTagArb = fc
  .tuple(
    fc.stringMatching(/^[a-z]{2,6}$/).filter((name) => !KNOWN_DMARC_TAGS.has(name)),
    fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,7}$/),
  )
  .map(([name, value]) => ({ name, value }));

describe("DMARC record parsing properties", () => {
  it("round-trips arbitrary valid WritableDmarcRecord values and fallback policy chains", () => {
    fc.assert(
      fc.property(
        fc
          .record({
            p: fc.option(policyArb, { nil: undefined }),
            t: fc.option(flagArb, { nil: undefined }),
            psd: fc.option(psdArb, { nil: undefined }),
            np: fc.option(policyArb, { nil: undefined }),
            sp: fc.option(policyArb, { nil: undefined }),
            adkim: fc.option(alignArb, { nil: undefined }),
            aspf: fc.option(alignArb, { nil: undefined }),
            rua: fc.option(fc.array(mailtoArb, { minLength: 1, maxLength: 3 }), { nil: undefined }),
            ruf: fc.option(fc.array(mailtoArb, { minLength: 1, maxLength: 2 }), { nil: undefined }),
            fo: fc.option(foArb, { nil: undefined }),
            unknownTags: fc.option(
              fc.uniqueArray(unknownTagArb, { selector: ({ name }) => name, maxLength: 2 }),
              { nil: undefined },
            ),
          })
          .filter((input) => input.p !== undefined || input.rua !== undefined),
        (input) => {
          const clean = Object.fromEntries(
            Object.entries(input).filter(([, v]) => v !== undefined),
          );
          const raw = writeDmarcRecord(clean);
          const parsed = parseDmarcRecord(raw);

          expect(parsed.valid).toBe(true);
          expect(parsed.errors).toEqual([]);
          const hasCurrentOnly =
            input.t !== undefined || input.psd !== undefined || input.np !== undefined;
          expect(parsed.generation).toBe(hasCurrentOnly ? "current" : "common");

          const expectedEffective = input.p ?? "none";
          const expectedSp = input.sp ?? expectedEffective;
          const expectedNp = input.np ?? expectedSp;
          expect(parsed.effectivePolicy).toBe(expectedEffective);
          expect(parsed.existingSubdomainPolicy).toBe(expectedSp);
          expect(parsed.nonExistentSubdomainPolicy).toBe(expectedNp);
          expect(parsed.tags.fo).toEqual(input.fo ?? null);
          expect(parsed.tags.rua?.map(({ uri }) => uri) ?? null).toEqual(input.rua ?? null);
          expect(parsed.tags.ruf?.map(({ uri }) => uri) ?? null).toEqual(input.ruf ?? null);
          for (const tag of input.unknownTags ?? []) {
            expect(parsed.unknownTags[tag.name]).toBe(tag.value);
          }
          expect(parsed.orderedTags.map(({ name }) => name)).toEqual([
            "v",
            ...(["p", "t", "psd", "np", "sp", "adkim", "aspf", "rua", "ruf", "fo"] as const).filter(
              (k) => input[k] !== undefined,
            ),
            ...(input.unknownTags ?? []).map(({ name }) => name),
          ]);
          expect(isBasicDmarcRecord(raw)).toBe(true);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("warns on mixed-generation records, rejects missing legacy p, and rejects case-mismatched v=dmarc1", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("np=reject", "psd=n", "t=y"),
        fc.constantFrom("pct=50", "rf=afrf", "ri=3600"),
        policyArb,
        (currentTag, legacyTag, p) => {
          const mixed = parseDmarcRecord(`v=DMARC1; p=${p}; ${currentTag}; ${legacyTag}`);
          expect(mixed.generation).toBe("mixed");
          expect(mixed.valid).toBe(true);
          expect(mixed.warnings.join(" ")).toContain("mixes current-only and legacy-only tags");

          const legacyWithoutP = parseDmarcRecord(`v=DMARC1; ${legacyTag}`);
          expect(legacyWithoutP.generation).toBe("legacy");
          expect(legacyWithoutP.valid).toBe(false);
          expect(legacyWithoutP.effectivePolicy).toBeNull();

          const badCase = parseDmarcRecord(`v=dmarc1; p=${p}`);
          expect(badCase.valid).toBe(false);
          expect(isBasicDmarcRecord(`v=dmarc1; p=${p}`)).toBe(false);
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          policyArb.map((p) => ({
            raw: `v=DMARC1; p=${p}; p=none`,
            fragment: "appears more than once",
          })),
          policyArb.map((p) => ({ raw: `v=DMARC1;; p=${p}`, fragment: "empty tag" })),
          policyArb.map((p) => ({ raw: `v=DMARC1; badtag; p=${p}`, fragment: "position 2" })),
          policyArb.map((p) => ({ raw: `v=DMARC1; 1bad=x; p=${p}`, fragment: "position 2" })),
          fc.stringMatching(/^[a-z]{2,4}$/).map((bad) => ({
            raw: `v=DMARC1; p=reject; pct=${bad}`,
            fragment: "unsigned integer",
          })),
          fc.stringMatching(/^[a-z]{2,4}$/).map((bad) => ({
            raw: `v=DMARC1; p=reject; ri=${bad}`,
            fragment: "unsigned integer",
          })),
          fc.constant({ raw: "v=DMARC1; p=reject; rf=bad!fmt", fragment: "invalid report format" }),
          fc.constant({ raw: "v=DMARC1; p=reject; rua=,", fragment: "empty URI" }),
          fc.constant({ raw: "v=DMARC1; p=reject; rua=not-a-uri", fragment: "invalid URI" }),
        ),
        ({ raw, fragment }) => {
          const parsed = parseDmarcRecord(raw);
          expect(parsed.valid).toBe(false);
          expect(parsed.errors.join(" ")).toContain(fragment);
          expect(assessDmarcRecords([raw]).status).toBe("invalid");
        },
      ),
      { numRuns: 30 },
    );

    const httpsRua = parseDmarcRecord("v=DMARC1; p=reject; rua=https://reports.example.test/dmarc");
    expect(httpsRua.valid).toBe(true);
    expect(httpsRua.tags.rua?.[0]?.destinationDomain).toBe("reports.example.test");
    expect(parseDmarcRecord("v=DMARC1; p=reject;").valid).toBe(true);
    expect(normalizeDomain(`${"a".repeat(64)}.example.test`)).toBeNull();
    expect(normalizeDomain("_bad.example.test")).toBeNull();

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant({ p: "reject" as const, unknownTags: [{ name: "1bad", value: "v" }] }),
          fc.constant({ p: "reject" as const, unknownTags: [{ name: "p", value: "none" }] }),
          fc.constant({ p: "reject" as const, unknownTags: [{ name: "ext", value: "a;b" }] }),
          fc.constant({
            p: "reject" as const,
            unknownTags: [
              { name: "ext", value: "a" },
              { name: "ext", value: "b" },
            ],
          }),
          fc.constant({ p: "reject" as const, rua: ["not-a-uri"] }),
          fc.constant({ p: "reject" as const, rua: ["https://reports.example.invalid/;sp=none"] }),
          fc.constant({ p: "reject" as const, ruf: ["mailto:dmarc@example.invalid;sp=none"] }),
        ),
        (badWrite) => {
          expect(() => writeDmarcRecord(badWrite)).toThrow();
        },
      ),
      { numRuns: 20 },
    );
  });

  it("keeps normalizeDomain idempotent, assessDmarcRecords cardinality-exact, and never throws", () => {
    fc.assert(
      fc.property(
        fc.array(domainLabelArb, { minLength: 1, maxLength: 3 }),
        fc.stringMatching(/^[a-z]{2,6}$/),
        fc.boolean(),
        fc.boolean(),
        (labels, tld, upper, trailingDot) => {
          const joined = `${[...labels, tld].join(".")}${trailingDot ? "." : ""}`;
          const input = upper ? `  ${joined.toUpperCase()}  ` : joined;
          const normalized = normalizeDomain(input);
          expect(normalized).toBe([...labels, tld].join("."));
          if (normalized !== null) {
            expect(normalizeDomain(normalized)).toBe(normalized);
          }
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{3,8}=val$/), { maxLength: 3 }),
        fc.array(policyArb, { minLength: 0, maxLength: 3 }),
        (noise, policies) => {
          const records = [...noise, ...policies.map((p) => `v=DMARC1; p=${p}`)];
          const assessment = assessDmarcRecords(records);
          if (policies.length === 0) expect(assessment.status).toBe("missing");
          else if (policies.length === 1) expect(assessment.status).toBe("valid");
          else expect(assessment.status).toBe("multiple");
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(fc.string(), (arbitrary) => {
        const parsed = parseDmarcRecord(arbitrary);
        expect(parsed.valid).toBe(parsed.errors.length === 0);
        expect(policyStrength(parsed.effectivePolicy)).toBeGreaterThanOrEqual(0);
        expect(policyStrength(parsed.effectivePolicy)).toBeLessThanOrEqual(2);
      }),
      { numRuns: 40 },
    );
  });
});

function resolverWith(records: readonly string[]): Resolver & {
  queries: string[];
} {
  return {
    queries: [],
    query(name): Promise<DnsResponse> {
      this.queries.push(name);
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: {
          Status: 0,
          Answer: records.map((data) => ({
            name,
            type: 16,
            TTL: 300,
            data,
          })),
        },
      });
    },
  };
}
