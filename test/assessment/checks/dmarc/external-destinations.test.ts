import { describe, expect, it } from "vitest";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";
import externalDestinationCheck, {
  assessExternalDestinations,
  isWithinOrganisationalDomain,
} from "../../../../src/assessment/checks/dmarc/external-destinations";
import { parseDmarcRecord } from "../../../../src/assessment/checks/dmarc/record";

describe("DMARC external destination authorization", () => {
  it("detects destinations from rua and ruf and queries in the required direction", async () => {
    const record = parseDmarcRecord(
      "v=DMARC1; p=reject; rua=mailto:aggregate@reports.external.test; ruf=mailto:failure@reports.external.test",
    );
    const authorizationName = "policy.example.test._report._dmarc.reports.external.test";
    const resolver = mappedResolver({
      [authorizationName]: ["v=DMARC1;"],
    });

    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      resolver,
      "self-hosted.invalid",
    );

    expect(resolver.queries).toEqual([authorizationName]);
    expect(result.checkedAuthorizationRecords).toBe(1);
    expect(result.destinations).toEqual([
      expect.objectContaining({
        destinationDomain: "reports.external.test",
        tags: ["rua", "ruf"],
        status: "authorized",
        authorizationName,
      }),
    ]);
  });

  it("does not accept literal surrounding quotes as external authorisation", async () => {
    const record = parseDmarcRecord("v=DMARC1; p=reject; rua=mailto:a@reports.external.test");
    const name = "policy.example.test._report._dmarc.reports.external.test";
    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      mappedResolver({ [name]: ['"v=DMARC1;"'] }),
    );
    expect(result.destinations[0]?.status).toBe("unauthorized");
  });

  it("does not accept a record published in the reverse direction", async () => {
    const record = parseDmarcRecord("v=DMARC1; p=reject; rua=mailto:a@reports.external.test");
    const reversed = "reports.external.test._report._dmarc.policy.example.test";
    const resolver = mappedResolver({ [reversed]: ["v=DMARC1;"] });

    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      resolver,
    );

    expect(resolver.queries).toEqual(["policy.example.test._report._dmarc.reports.external.test"]);
    expect(result.destinations[0]?.status).toBe("unauthorized");
  });

  it("reports missing authorization as uncertain and gives the exact record", async () => {
    const record = parseDmarcRecord("v=DMARC1; p=reject; rua=mailto:a@reports.external.test");

    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      mappedResolver({}),
    );

    expect(result.destinations[0]).toMatchObject({
      status: "unauthorized",
      remediation:
        'Publish TXT policy.example.test._report._dmarc.reports.external.test with value "v=DMARC1;". Individual receiver enforcement has not been independently verified; some receivers may ignore reports to an unauthorized destination.',
    });
  });

  it("recognizes internal destinations without DNS and verifies _report._dmarc for external self-hosted destinations", async () => {
    const record = parseDmarcRecord(
      "v=DMARC1; p=reject; rua=mailto:a@reports.example.test,mailto:b@ingest.self.test",
    );
    const authName = "policy.example.test._report._dmarc.ingest.self.test";
    const authorizedResolver = mappedResolver({ [authName]: ["v=DMARC1;"] });

    const authorizedResult = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      authorizedResolver,
      "self.test",
    );

    expect(authorizedResolver.queries).toEqual([authName]);
    expect(authorizedResult.destinations.map(({ status }) => status)).toEqual([
      "internal",
      "self-hosted",
    ]);

    const missingAuthResolver = mappedResolver({});
    const missingAuthResult = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      missingAuthResolver,
      "self.test",
    );
    expect(missingAuthResolver.queries).toEqual([authName]);
    expect(missingAuthResult.destinations.map(({ status }) => status)).toEqual([
      "internal",
      "unauthorized",
    ]);
    expect(isWithinOrganisationalDomain("reports.example.test", "example.test")).toBe(true);
    expect(isWithinOrganisationalDomain("notexample.test", "example.test")).toBe(false);
  });

  it("bounds authorization work to sixteen unique destination domains", async () => {
    const destinations = Array.from(
      { length: 17 },
      (_, index) => `mailto:r@destination-${String(index)}.external.test`,
    ).join(",");
    const record = parseDmarcRecord(`v=DMARC1; p=reject; rua=${destinations}`);
    const resolver = mappedResolver({});

    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      resolver,
    );

    expect(result.truncated).toBe(true);
    expect(result.destinations).toHaveLength(16);
    expect(resolver.queries).toHaveLength(16);
  });

  it("rejects authorization records whose exact version tag is not first", async () => {
    const record = parseDmarcRecord("v=DMARC1; p=reject; rua=mailto:a@reports.external.test");
    const name = "policy.example.test._report._dmarc.reports.external.test";
    const resolver = mappedResolver({
      [name]: ["p=none; v=DMARC1", "v=dmarc1;"],
    });

    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      resolver,
    );

    expect(result.destinations[0]?.status).toBe("unauthorized");
  });

  it("keeps lookup failures inconclusive and continues with later destinations", async () => {
    const record = parseDmarcRecord(
      "v=DMARC1; p=reject; rua=mailto:a@first.external.test,mailto:b@second.external.test",
    );
    const first = "policy.example.test._report._dmarc.first.external.test";
    const second = "policy.example.test._report._dmarc.second.external.test";
    const resolver = mappedResolver({ [second]: ["v=DMARC1;"] }, [first]);

    const result = await assessExternalDestinations(
      "policy.example.test",
      "example.test",
      record,
      resolver,
    );

    expect(resolver.queries).toEqual([first, second]);
    expect(result.checkedAuthorizationRecords).toBe(1);
    expect(result.destinations).toEqual([
      expect.objectContaining({
        destinationDomain: "first.external.test",
        status: "inconclusive",
        authorizationName: first,
        remediation: null,
      }),
      expect.objectContaining({
        destinationDomain: "second.external.test",
        status: "authorized",
      }),
    ]);
  });

  it("does not generate remediation for an invalid authorization name", async () => {
    const policyDomain = `${"p".repeat(63)}.${"q".repeat(63)}.${"r".repeat(63)}.test`;
    const destinationDomain = `${"d".repeat(63)}.external.test`;
    const laterDestination = "short.test";
    const laterAuthorization = `${policyDomain}._report._dmarc.${laterDestination}`;
    const record = parseDmarcRecord(
      `v=DMARC1; p=reject; rua=mailto:a@${destinationDomain},mailto:b@${laterDestination}`,
    );
    const resolver = mappedResolver({ [laterAuthorization]: ["v=DMARC1;"] });

    const result = await assessExternalDestinations(policyDomain, policyDomain, record, resolver);

    expect(resolver.queries).toEqual([laterAuthorization]);
    expect(result.destinations[0]).toMatchObject({
      status: "inconclusive",
      authorizationName: null,
      remediation: null,
    });
    expect(result.destinations[0]?.detail).toContain("no safe publication instruction");
    expect(result.destinations[1]?.status).toBe("authorized");
  });
});

describe("external destination check plugin", () => {
  it("uses the permanent ID and policy prerequisite", () => {
    expect(externalDestinationCheck.check.id).toBe("dmarc-external-destination");
    expect(externalDestinationCheck.prerequisites).toEqual(["dmarc-policy"]);
  });

  it("verifies _report._dmarc authorization for a configured external self-hosted destination", async () => {
    const authName = "policy.example.test._report._dmarc.reports.self.test";
    const authorizedResolver = mappedResolver({
      "_dmarc.policy.example.test": ["v=DMARC1; p=reject; psd=n; rua=mailto:a@reports.self.test"],
      [authName]: ["v=DMARC1;"],
    });

    const passFinding = await externalDestinationCheck.check.run({
      domain: "policy.example.test",
      resolver: authorizedResolver,
      reportingDomain: "reports.self.test",
    });

    expect(passFinding.status).toBe("pass");
    expect(passFinding.observed).toContain("self-hosted");
    expect(authorizedResolver.queries).toEqual(["_dmarc.policy.example.test", authName]);

    const unauthorizedResolver = mappedResolver({
      "_dmarc.policy.example.test": ["v=DMARC1; p=reject; psd=n; rua=mailto:a@reports.self.test"],
    });
    const warnFinding = await externalDestinationCheck.check.run({
      domain: "policy.example.test",
      resolver: unauthorizedResolver,
      reportingDomain: "reports.self.test",
    });
    expect(warnFinding.status).toBe("warn");
    expect(warnFinding.observed).toContain("unauthorized");
  });

  it("warns without claiming that a missing authorization definitely drops reports", async () => {
    const resolver = mappedResolver({
      "_dmarc.policy.example.test": [
        "v=DMARC1; p=reject; psd=n; rua=mailto:a@reports.external.test",
      ],
    });

    const finding = await externalDestinationCheck.check.run({
      domain: "policy.example.test",
      resolver,
      reportingDomain: "reports.self.test",
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain(
      "Individual receiver enforcement has not been independently verified",
    );
    expect(finding.detail).not.toContain("reports are being dropped");
  });

  it("does not pass when self-hosted evidence is unavailable", async () => {
    const authName = "policy.example.test._report._dmarc.reports.external.test";
    const resolver = mappedResolver({
      "_dmarc.policy.example.test": [
        "v=DMARC1; p=reject; psd=n; rua=mailto:a@reports.external.test",
      ],
      [authName]: ["v=DMARC1;"],
    });

    const finding = await externalDestinationCheck.check.run({
      domain: "policy.example.test",
      resolver,
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("not assessable");
  });

  it("reports one failed authorization lookup as error without aborting others", async () => {
    const first = "policy.example.test._report._dmarc.first.external.test";
    const second = "policy.example.test._report._dmarc.second.external.test";
    const resolver = mappedResolver(
      {
        "_dmarc.policy.example.test": [
          "v=DMARC1; p=reject; psd=n; rua=mailto:a@first.external.test,mailto:b@second.external.test",
        ],
        [second]: ["v=DMARC1;"],
      },
      [first],
    );

    const finding = await externalDestinationCheck.check.run({
      domain: "policy.example.test",
      resolver,
      reportingDomain: "reports.self.test",
    });

    expect(finding.status).toBe("error");
    expect(finding.observed).toContain("first.external.test=inconclusive");
    expect(finding.observed).toContain("second.external.test=authorized");
    expect(finding.detail).toContain("did not return a conclusive DNS response");
  });
});

function mappedResolver(
  records: Readonly<Record<string, readonly string[]>>,
  failingNames: readonly string[] = [],
): Resolver & { queries: string[] } {
  return {
    queries: [],
    query(name): Promise<DnsResponse> {
      this.queries.push(name);
      if (failingNames.includes(name)) {
        return Promise.resolve({
          transport: "json",
          resolver: "primary",
          message: { Status: 2, Answer: [] },
        });
      }
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: {
          Status: 0,
          Answer: (records[name] ?? []).map((record) => ({
            name,
            type: 16,
            TTL: 300,
            data: record,
          })),
        },
      });
    },
  };
}
