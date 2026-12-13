import { describe, expect, it, vi } from "vitest";

import dane from "../../../../src/assessment/checks/tls/dane";
import {
  SmtpProbeUnavailableError,
  type SmtpProbeRequestV1,
  type SmtpProbeResultV1,
} from "../../../../src/assessment/prober";
import { SmtpProbeStaleTargetError } from "../../../../src/assessment/smtp-probe-client";
import type { Resolver } from "../../../../src/shared/resolver";

describe("DANE structural check", () => {
  it("reports absent DANE without outscoring partial coverage", async () => {
    const absent = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([], true);
    });
    await expect(
      dane.check.run({ domain: "example.invalid", resolver: absent }),
    ).resolves.toMatchObject({ status: "warn" });

    const partial = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message(
          [
            { name, type: 15, TTL: 60, data: "10 mx1.invalid." },
            { name, type: 15, TTL: 60, data: "20 mx2.invalid." },
          ],
          true,
        );
      }
      if (name === "_25._tcp.mx1.invalid" && type === "TLSA") {
        return message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"01".repeat(32)}` }], true);
      }
      return message([], true);
    });
    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver: partial,
    });
    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("partial");
  });

  it("rejects unsigned TLSA and records the live-matching limitation", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }]);
      }
      return message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"01".repeat(32)}` }]);
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("decorative");
    expect(finding.detail).toContain("Live certificate matching");
  });

  it("flags malformed TLSA data instead of treating it as absent DANE", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([{ name, type: 52, TTL: 60, data: "not TLSA data" }], true);
    });

    await expect(dane.check.run({ domain: "example.invalid", resolver })).resolves.toMatchObject({
      status: "fail",
    });
  });

  it("rejects a SHA-256 TLSA record with the wrong digest length", async () => {
    const resolver = jsonResolver((name, type) => {
      if (type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([{ name, type: 52, TTL: 60, data: "3 1 1 abcd" }], true);
    });

    await expect(dane.check.run({ domain: "example.invalid", resolver })).resolves.toMatchObject({
      status: "fail",
    });
  });

  it("rejects oversized full-certificate associations before constructing a probe", async () => {
    const probe = vi.fn();
    const resolver = jsonResolver((name, type) =>
      type === "MX"
        ? message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true)
        : message([{ name, type: 52, TTL: 60, data: `3 0 0 ${"ab".repeat(8193)}` }], true),
    );

    const finding = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver,
      smtpProbeAuthorizer: authorized(),
      smtpProber: { probe },
    });

    expect(finding.status).toBe("fail");
    expect(probe).not.toHaveBeenCalled();
  });

  it("rejects malformed MX targets before TLSA lookup or probe construction", async () => {
    const probe = vi.fn();
    const resolver = jsonResolver((name, type) =>
      type === "MX"
        ? message([{ name, type: 15, TTL: 60, data: "10 _invalid.example.invalid." }], true)
        : message([], true),
    );

    const finding = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver,
      smtpProbeAuthorizer: authorized(),
      smtpProber: { probe },
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("invalid hostname");
    expect(probe).not.toHaveBeenCalled();
  });

  it("fails invalid TLSA data before warning about partial MX coverage", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message(
          [
            { name, type: 15, TTL: 60, data: "10 mx1.invalid." },
            { name, type: 15, TTL: 60, data: "20 mx2.invalid." },
          ],
          true,
        );
      }
      if (name === "_25._tcp.mx1.invalid" && type === "TLSA") {
        return message([{ name, type: 52, TTL: 60, data: "3 1 1 not-hex" }], true);
      }
      return message([], true);
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("invalid");
    expect(finding.detail).not.toContain("partial");
  });

  it("keeps DNS-only TLSA evidence skipped instead of counting it as a pass", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"ab".repeat(32)}` }], true);
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("recommended, DNSSEC-validated TLSA records");
    expect(finding.detail).toContain("Live certificate matching");
  });

  it("passes only after every MX has a live DNSSEC-validated TLSA match", async () => {
    const requests: SmtpProbeRequestV1[] = [];
    const finding = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver: daneResolver(["mx1.invalid", "mx2.invalid"]),
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe(request: SmtpProbeRequestV1) {
          requests.push(request);
          return Promise.resolve(probeResult(request, "matched"));
        },
      },
    });

    expect(finding.status).toBe("pass");
    expect(requests.map((request) => request.target.mxHost)).toEqual([
      "mx1.invalid",
      "mx2.invalid",
    ]);
    expect(requests.every((request) => request.target.port === 25)).toBe(true);
  });

  it("canonicalizes the owned policy domain before live-probe authorization", async () => {
    const requests: SmtpProbeRequestV1[] = [];
    const resolver = jsonResolver((name, type) =>
      type === "MX"
        ? message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true)
        : message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"ab".repeat(32)}` }], true),
    );

    await dane.check.run({
      domain: "Example.Invalid.",
      tenantId: "tenant-one",
      resolver,
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe(request: SmtpProbeRequestV1) {
          requests.push(request);
          return Promise.resolve(probeResult(request, "matched"));
        },
      },
    });

    expect(requests[0]?.target.policyDomain).toBe("example.invalid");
  });

  it("keeps an invalid client hello name distinct from probe unavailability", async () => {
    const probe = vi.fn();

    const finding = await dane.check.run({
      domain: "example.invalid",
      reportingDomain: "_invalid.example.invalid",
      tenantId: "tenant-one",
      resolver: daneResolver(["mx.invalid"]),
      smtpProbeAuthorizer: authorized(),
      smtpProber: { probe },
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("client hello name is invalid");
    expect(probe).not.toHaveBeenCalled();
  });

  it("propagates probe integrity faults but keeps typed service outages unavailable", async () => {
    const base = {
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver: daneResolver(["mx.invalid"]),
      smtpProbeAuthorizer: authorized(),
    };

    await expect(
      dane.check.run({
        ...base,
        smtpProber: { probe: () => Promise.reject(new Error("synthetic integrity fault")) },
      }),
    ).rejects.toThrow("synthetic integrity fault");

    await expect(
      dane.check.run({
        ...base,
        smtpProber: {
          probe: () => Promise.reject(new SmtpProbeUnavailableError("synthetic outage")),
        },
      }),
    ).resolves.toMatchObject({ status: "skipped" });
  });

  it("fails a verified mismatch but keeps an unavailable MX skipped", async () => {
    const mismatch = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver: daneResolver(["mx1.invalid"]),
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe: (request: SmtpProbeRequestV1) =>
          Promise.resolve(probeResult(request, "not-matched")),
      },
    });
    expect(mismatch.status).toBe("fail");

    const unavailable = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver: daneResolver(["mx1.invalid", "mx2.invalid"]),
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe: (request: SmtpProbeRequestV1) =>
          Promise.resolve(
            request.target.mxHost === "mx1.invalid"
              ? probeResult(request, "matched")
              : failedProbeResult(request),
          ),
      },
    });
    expect(unavailable.status).toBe("skipped");
  });

  it.each([
    {
      expected: "partial",
      resolver: jsonResolver((name, type) => {
        if (name === "example.invalid" && type === "MX") {
          return message(
            [
              { name, type: 15, TTL: 60, data: "10 mx1.invalid." },
              { name, type: 15, TTL: 60, data: "20 mx2.invalid." },
            ],
            true,
          );
        }
        return name === "_25._tcp.mx1.invalid"
          ? message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"ab".repeat(32)}` }], true)
          : message([], true);
      }),
    },
    {
      expected: "recommended",
      resolver: daneResolver(["mx1.invalid"], `2 0 1 ${"cd".repeat(32)}`),
    },
  ])("retains the $expected structural warning when live matching is unavailable", async (test) => {
    const finding = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver: test.resolver,
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe: (request: SmtpProbeRequestV1) => Promise.resolve(failedProbeResult(request)),
      },
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain(test.expected);
    expect(finding.detail).toContain("could not complete");
  });

  it("live-probes a valid DANE-TA record without promoting it to the recommended profile", async () => {
    const requests: SmtpProbeRequestV1[] = [];
    const finding = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver: daneResolver(["mx1.invalid"], `2 0 1 ${"cd".repeat(32)}`),
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe(request: SmtpProbeRequestV1) {
          requests.push(request);
          return Promise.resolve(probeResult(request, "matched"));
        },
      },
    });

    expect(requests[0]?.tlsaRecords[0]?.usage).toBe(2);
    expect(finding.status).toBe("warn");
  });

  it("treats NXDOMAIN (Status 3) on an individual MX TLSA lookup as no TLSA rather than aborting with skipped", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message(
          [
            { name, type: 15, TTL: 60, data: "10 mx1.invalid." },
            { name, type: 15, TTL: 60, data: "20 mx2.invalid." },
          ],
          true,
        );
      }
      if (name === "_25._tcp.mx1.invalid" && type === "TLSA") {
        return message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"ab".repeat(32)}` }], true);
      }
      return { Status: 3, AD: true, Answer: [] };
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("partial");
  });

  it("does not block on dnssec-records so unsigned domains can still be checked for decorative TLSA", () => {
    expect(dane.prerequisites).toEqual(["mx-hygiene"]);
  });

  it("retries once with fresh DNS lookup when the probe rejects a stale cached TLSA with 403", async () => {
    const staleTlsa = `3 1 1 ${"11".repeat(32)}`;
    const freshTlsa = `3 1 1 ${"22".repeat(32)}`;
    const seenTlsa: string[] = [];
    const resolver = {
      query(name: string, type: string): Promise<never> {
        return Promise.resolve({
          transport: "json",
          resolver: "primary",
          message:
            type === "MX"
              ? message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true)
              : message([{ name, type: 52, TTL: 60, data: staleTlsa }], true),
        }) as never;
      },
      queryFresh(name: string, type: string): Promise<never> {
        return Promise.resolve({
          transport: "json",
          resolver: "primary",
          message:
            type === "MX"
              ? message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true)
              : message([{ name, type: 52, TTL: 60, data: freshTlsa }], true),
        }) as never;
      },
    } as Resolver;

    const finding = await dane.check.run({
      domain: "example.invalid",
      tenantId: "tenant-one",
      resolver,
      smtpProbeAuthorizer: authorized(),
      smtpProber: {
        probe(request: SmtpProbeRequestV1) {
          const association = request.tlsaRecords[0]?.associationData ?? "";
          seenTlsa.push(association);
          if (association === "11".repeat(32)) {
            return Promise.reject(new SmtpProbeStaleTargetError("target-not-authorized"));
          }
          return Promise.resolve(probeResult(request, "matched"));
        },
      },
    });

    expect(seenTlsa).toEqual(["11".repeat(32), "22".repeat(32)]);
    expect(finding.status).toBe("pass");
  });
});

function daneResolver(hosts: readonly string[], tlsaData = `3 1 1 ${"ab".repeat(32)}`): Resolver {
  return jsonResolver((name, type) => {
    if (name === "example.invalid" && type === "MX") {
      return message(
        hosts.map((host, index) => ({
          name,
          type: 15,
          TTL: 60,
          data: `${String(index + 10)} ${host}.`,
        })),
        true,
      );
    }
    return message([{ name, type: 52, TTL: 60, data: tlsaData }], true);
  });
}

function authorized() {
  return {
    authorize: ({ tenantId, policyDomain }: { tenantId: string; policyDomain: string }) =>
      Promise.resolve({ status: "authorized", tenantId, policyDomain }),
  };
}

function probeResult(
  request: SmtpProbeRequestV1,
  status: "matched" | "not-matched",
): SmtpProbeResultV1 {
  return {
    version: "smtp-probe.v1",
    requestId: request.requestId,
    target: request.target,
    status: "completed",
    startedAt: "2026-09-03T00:00:00.000Z",
    completedAt: "2026-09-03T00:00:01.000Z",
    starttls: { advertised: true, negotiated: true, replyCode: 220, failure: null },
    tls: {
      version: "TLSv1.3",
      cipher: "TLS_SYNTHETIC",
      peerNameMatched: true,
      peerCertificates: [
        {
          position: 0,
          subject: "CN=mx.invalid",
          issuer: "CN=Synthetic issuer",
          serialNumber: "01",
          notBefore: "2026-09-01T00:00:00.000Z",
          notAfter: "2026-10-01T00:00:00.000Z",
          sha256Fingerprint: "cd".repeat(32),
          spkiSha256: "ab".repeat(32),
        },
      ],
      leafExpiresAt: "2026-10-01T00:00:00.000Z",
    },
    tlsa: {
      status,
      dnssecValidated: true,
      matchedRecordIndexes: status === "matched" ? [0] : [],
      detail: null,
    },
    error: null,
  };
}

function failedProbeResult(request: SmtpProbeRequestV1): SmtpProbeResultV1 {
  return {
    ...probeResult(request, "not-matched"),
    status: "failed",
    starttls: {
      advertised: false,
      negotiated: false,
      replyCode: null,
      failure: { code: "connect-timeout", detail: "Synthetic timeout", retryable: true },
    },
    tls: {
      version: null,
      cipher: null,
      peerNameMatched: null,
      peerCertificates: [],
      leafExpiresAt: null,
    },
    tlsa: {
      status: "not-evaluated",
      dnssecValidated: true,
      matchedRecordIndexes: [],
      detail: "Probe unavailable",
    },
    error: { code: "connect-timeout", detail: "Synthetic timeout", retryable: true },
  };
}

function jsonResolver(
  response: (
    name: string,
    type: string,
  ) => {
    Status: number;
    AD?: boolean;
    Answer: readonly {
      name: string;
      type: number;
      TTL: number;
      data: string;
    }[];
  },
): Resolver {
  return {
    query(name, type): Promise<never> {
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: response(name, type),
      }) as never;
    },
  };
}

function message(
  Answer: readonly { name: string; type: number; TTL: number; data: string }[],
  AD?: boolean,
) {
  return AD === undefined ? { Status: 0, Answer } : { Status: 0, AD, Answer };
}
