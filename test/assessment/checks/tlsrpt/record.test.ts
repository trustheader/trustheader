import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import tlsRptRecordCheck, {
  parseTlsRptRecord,
} from "../../../../src/assessment/checks/tlsrpt/record";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";
import { withWireTxt } from "../../../fixtures/dns/txt";

describe("TLS reporting record", () => {
  it("parses comma-separated mailto and HTTPS destinations", () => {
    const parsed = parseTlsRptRecord(
      "v=TLSRPTv1; rua=mailto:tls@example.test, https://reports.example.test/v1/tls; ",
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.destinations).toEqual([
      { raw: "mailto:tls@example.test", scheme: "mailto" },
      {
        raw: "https://reports.example.test/v1/tls",
        scheme: "https",
      },
    ]);
    expect(parsed.errors).toEqual([]);
  });

  it("ignores syntactically valid extension fields", () => {
    const parsed = parseTlsRptRecord(
      "v=TLSRPTv1; future.flag=enabled; rua=mailto:tls@example.test",
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.destinations).toEqual([{ raw: "mailto:tls@example.test", scheme: "mailto" }]);
  });

  it("reports invalid fields using their original record position", () => {
    const parsed = parseTlsRptRecord("v=TLSRPTv1; malformed; rua=mailto:tls@example.test");

    expect(parsed.errors).toContain("Field 2 is not a key/value pair.");
  });

  describe("TLS reporting record check", () => {
    const rua = "; rua=mailto:tls@example.test";
    it.each([
      [[`v=TLSRPTv1 \t${rua}`], "pass"],
      [[`v=TLSRPTv1\n${rua}`], "info"],
      [[` v=TLSRPTv1${rua}`], "info"],
      [["v=TLSRPTv1"], "fail"],
      [[`v=TLSRPTv1 ${rua}`, `v=TLSRPTv1${rua}`], "pass"],
    ] as const)("assesses version boundaries in %j as %s", async (records, status) => {
      const finding = await tlsRptRecordCheck.check.run({
        domain: "mail.example.test",
        resolver: resolverWith(records),
      });
      expect(finding.status).toBe(status);
    });

    it("retrieves and assesses a split TXT record", async () => {
      const resolver = withWireTxt(resolverWith([]), "_smtp._tls.mail.example.test", [
        "v=TLSRPTv1; ru",
        "a=mailto:tls@example.test,https://reports.example.test/v1/tls",
      ]);

      const finding = await tlsRptRecordCheck.check.run({
        domain: "mail.example.test",
        resolver,
      });

      expect(tlsRptRecordCheck.check.id).toBe("tls-reporting");
      expect(finding.status).toBe("pass");
      expect(finding.observed).toContain("mailto:tls@example.test");
      expect(finding.observed).toContain("https://reports.example.test/v1/tls");
      expect(finding.detail).toContain("no external-destination authorisation mechanism");
    });

    it.each([
      ["no version record", ["unrelated TXT record"]],
      [
        "more than one version record",
        [
          "v=TLSRPTv1; rua=mailto:first@example.test",
          "v=TLSRPTv1; rua=https://reports.example.test/tls",
        ],
      ],
    ])("reports TLS reporting as not implemented for %s", async (_, records) => {
      const finding = await tlsRptRecordCheck.check.run({
        domain: "mail.example.test",
        resolver: resolverWith(records),
      });

      expect(finding.status).toBe("info");
      expect(finding.observed).toBe("TLS reporting is not implemented");
      expect(finding.detail).toContain("no external-destination authorisation mechanism");
    });

    it("fails one selected record whose syntax is invalid", async () => {
      const finding = await tlsRptRecordCheck.check.run({
        domain: "mail.example.test",
        resolver: resolverWith(["v=TLSRPTv1; rua=http://reports.example.test"]),
      });

      expect(finding.status).toBe("fail");
      expect(finding.detail).toContain("invalid reporting URI");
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

  it.each([
    ["v=tlsrptv1; rua=mailto:tls@example.test", "exact"],
    ["v=TLSRPTv1; future=enabled", "required rua"],
    ["v=TLSRPTv1; invalid field=enabled; rua=mailto:tls@example.test", "extension field"],
    ["v=TLSRPTv1; future=one=two; rua=mailto:tls@example.test", "extension field"],
  ])("rejects grammar violation in %s", (record, expectedError) => {
    const parsed = parseTlsRptRecord(record);

    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join(" ")).toContain(expectedError);
  });
});

const labelArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const mailtoDestArb = fc.tuple(labelArb, labelArb).map(([local, domain]) => ({
  raw: `mailto:${local}@${domain}.example.test`,
  scheme: "mailto" as const,
}));
const httpsDestArb = fc.tuple(labelArb, labelArb).map(([host, pathPart]) => ({
  raw: `https://${host}.example.test/${pathPart}`,
  scheme: "https" as const,
}));
const validExtFieldArb = fc
  .tuple(
    fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,8}$/).filter((k) => k.toLowerCase() !== "rua"),
    fc.stringMatching(/^[A-Za-z0-9._-]{1,8}$/),
  )
  .map(([k, v]) => `${k}=${v}`);

describe("TLS reporting record properties", () => {
  it("parses arbitrary valid v=TLSRPTv1 records with mailto/https rua lists and extension fields", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(mailtoDestArb, httpsDestArb), { minLength: 1, maxLength: 4 }),
        fc.array(validExtFieldArb, { maxLength: 3 }),
        fc.boolean(),
        (destinations, extensions, trailingSemicolon) => {
          const fields = [
            "v=TLSRPTv1",
            `rua=${destinations.map((d) => d.raw).join(", ")}`,
            ...extensions,
          ];
          const raw = `${fields.join("; ")}${trailingSemicolon ? ";" : ""}`;
          const parsed = parseTlsRptRecord(raw);

          expect(parsed.valid).toBe(true);
          expect(parsed.errors).toEqual([]);
          expect(parsed.destinations).toEqual(destinations);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects unsupported URI schemes, bad percent-escapes, forbidden delimiters, and arbitrary malformed inputs", () => {
    fc.assert(
      fc.property(fc.constantFrom("http", "ftp", "smtp"), labelArb, (scheme, host) => {
        const parsed = parseTlsRptRecord(`v=TLSRPTv1; rua=${scheme}://${host}.example.test`);
        expect(parsed.valid).toBe(false);
        expect(parsed.destinations).toEqual([]);
      }),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("v=TLSRPTv1; rua=mailto:bad"),
          fc.constant("v=TLSRPTv1; rua=https://"),
          fc.constant("v=TLSRPTv1; rua=https://reports.example.test/!10m"),
          fc.constant("v=TLSRPTv1; rua=https://reports.example.test/%ZZ"),
          fc.constant("v=TLSRPTv1; rua="),
        ),
        (bad) => {
          expect(parseTlsRptRecord(bad).valid).toBe(false);
        },
      ),
      { numRuns: 20 },
    );

    fc.assert(
      fc.property(fc.string(), (arbitrary) => {
        const parsed = parseTlsRptRecord(arbitrary);
        expect(parsed.valid).toBe(parsed.errors.length === 0);
      }),
      { numRuns: 100 },
    );
  });
});
