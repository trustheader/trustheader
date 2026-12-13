import { expect, it, vi } from "vitest";

import {
  isSmtpProbeRequestV1,
  isSmtpProbeResultV1,
  runSmtpProbeCheck,
  SMTP_PROBE_CONTRACT_VERSION,
  SMTP_PROBE_HTTP_CONTRACT,
  SMTP_PROBE_SECURITY_CONTRACT,
  type SmtpProbeAuthorizer,
  type SmtpProbeRequestV1,
  type SmtpProbeResultV1,
} from "../../src/assessment/prober";

it("returns skipped without evaluating when no prober client is configured", async () => {
  const evaluate = vi.fn();

  const finding = await runSmtpProbeCheck({
    checkId: "tls-live-starttls",
    client: null,
    tenantId: "tenant-one",
    authorizer: null,
    request: request(),
    evaluate,
  });

  expect(finding).toEqual({
    checkId: "tls-live-starttls",
    status: "skipped",
    observed: null,
    expected: "A configured external SMTP port-25 prober",
    detail: "Live SMTP probing is not configured; this check was not run.",
  });
  expect(evaluate).not.toHaveBeenCalled();
});

it("passes structured STARTTLS, certificate and TLSA evidence to a check", async () => {
  const result = probeResult();
  const observeExpiry = vi.fn();
  const evaluate = vi.fn(() =>
    Promise.resolve({
      checkId: "tls-live-starttls",
      status: "pass" as const,
      observed: result.tls.cipher,
      expected: "A negotiated TLS session",
      detail: null,
    }),
  );

  const finding = await runSmtpProbeCheck({
    checkId: "tls-live-starttls",
    client: { observeExpiry, probe: () => Promise.resolve(result) },
    tenantId: "tenant-one",
    authorizer: authorizer(),
    request: request(),
    evaluate,
  });

  expect(finding.status).toBe("pass");
  expect(evaluate).toHaveBeenCalledWith(result);
  expect(observeExpiry).toHaveBeenCalledWith("mx.example.invalid", "2026-09-18T00:00:00.000Z");
});

it("rejects TLSA match indexes outside the request record list", async () => {
  const result = probeResult();

  await expect(
    runSmtpProbeCheck({
      checkId: "tls-live-starttls",
      client: {
        probe: () =>
          Promise.resolve({
            ...result,
            tlsa: { ...result.tlsa, matchedRecordIndexes: [1] },
          }),
      },
      tenantId: "tenant-one",
      authorizer: authorizer(),
      request: request(),
      evaluate: () =>
        Promise.resolve({
          checkId: "tls-live-starttls",
          status: "pass",
          observed: null,
          expected: null,
          detail: null,
        }),
    }),
  ).rejects.toThrow("SMTP probe result does not match its request");
});

it("does not invoke the prober when the tenant does not own the policy domain", async () => {
  const probe = vi.fn(() => Promise.resolve(probeResult()));
  const evaluate = vi.fn();
  const authorize = vi.fn(() => Promise.resolve({ status: "denied" }));

  const finding = await runSmtpProbeCheck({
    checkId: "tls-dane",
    client: { probe },
    tenantId: "tenant-one",
    authorizer: { authorize },
    request: request(),
    evaluate,
  });

  expect(authorize).toHaveBeenCalledWith({
    tenantId: "tenant-one",
    policyDomain: "example.invalid",
  });
  expect(probe).not.toHaveBeenCalled();
  expect(evaluate).not.toHaveBeenCalled();
  expect(finding).toMatchObject({ checkId: "tls-dane", status: "skipped" });
});

it("rejects an authorization decision for another tenant before probing", async () => {
  const probe = vi.fn(() => Promise.resolve(probeResult()));

  const finding = await runSmtpProbeCheck({
    checkId: "tls-dane",
    client: { probe },
    tenantId: "tenant-one",
    authorizer: authorizer({ tenantId: "tenant-two" }),
    request: request(),
    evaluate: vi.fn(),
  });

  expect(probe).not.toHaveBeenCalled();
  expect(finding).toMatchObject({ checkId: "tls-dane", status: "skipped" });
});

it("keeps ownership-authority failure skipped and never invokes the prober", async () => {
  const probe = vi.fn(() => Promise.resolve(probeResult()));

  const finding = await runSmtpProbeCheck({
    checkId: "tls-dane",
    client: { probe },
    tenantId: "tenant-one",
    authorizer: {
      authorize: () => Promise.reject(new Error("synthetic ownership lookup outage")),
    },
    request: request(),
    evaluate: vi.fn(),
  });

  expect(probe).not.toHaveBeenCalled();
  expect(finding).toMatchObject({ checkId: "tls-dane", status: "skipped" });
  expect(finding.detail).toContain("ownership authorization is unavailable");
});

it("accepts only the frozen versioned port-25 request and result shapes", () => {
  expect(isSmtpProbeRequestV1(request())).toBe(true);
  expect(isSmtpProbeResultV1(probeResult())).toBe(true);
  expect(isSmtpProbeRequestV1({ ...request(), version: "smtp-probe.v2" })).toBe(false);
  expect(
    isSmtpProbeRequestV1({
      ...request(),
      target: { ...request().target, port: 587 },
    }),
  ).toBe(false);
  expect(
    isSmtpProbeResultV1({
      ...probeResult(),
      tls: { ...probeResult().tls, peerCertificates: [] },
    }),
  ).toBe(false);
});

it("rejects a TLSA SHA-256 association with the wrong digest length", () => {
  expect(
    isSmtpProbeRequestV1({
      ...request(),
      tlsaRecords: [
        {
          ...request().tlsaRecords[0],
          associationData: "ab".repeat(31),
        },
      ],
    }),
  ).toBe(false);
});

it("rejects a TLSA SHA-512 association with the wrong digest length", () => {
  expect(
    isSmtpProbeRequestV1({
      ...request(),
      tlsaRecords: [
        {
          ...request().tlsaRecords[0],
          matchingType: 2,
          associationData: "ab".repeat(63),
        },
      ],
    }),
  ).toBe(false);
});

it("rejects a TLSA match when STARTTLS was not negotiated", () => {
  const result = probeResult();

  expect(
    isSmtpProbeResultV1({
      ...result,
      starttls: {
        advertised: true,
        negotiated: false,
        replyCode: 454,
        failure: {
          code: "starttls-unavailable",
          detail: "Synthetic negotiation failure",
          retryable: true,
        },
      },
      tls: {
        version: null,
        cipher: null,
        peerNameMatched: null,
        peerCertificates: [],
        leafExpiresAt: null,
      },
    }),
  ).toBe(false);
});

it("rejects extra keys and excessive hostile-input cardinality", () => {
  expect(isSmtpProbeRequestV1({ ...request(), unexpected: true })).toBe(false);
  expect(
    isSmtpProbeRequestV1({
      ...request(),
      tlsaRecords: Array.from({ length: 33 }, () => request().tlsaRecords[0]),
    }),
  ).toBe(false);
  expect(
    isSmtpProbeResultV1({
      ...probeResult(),
      tls: {
        ...probeResult().tls,
        peerCertificates: Array.from({ length: 17 }, (_, position) => ({
          ...probeResult().tls.peerCertificates[0],
          position,
        })),
      },
    }),
  ).toBe(false);
});

it("exports fail-closed authentication and bounded anti-abuse controls", () => {
  expect(SMTP_PROBE_HTTP_CONTRACT).toMatchObject({
    method: "POST",
    path: "/v1/smtp/probes",
    requestContentType: "application/json",
  });
  expect(SMTP_PROBE_SECURITY_CONTRACT).toMatchObject({
    authentication: {
      required: true,
      failureMode: "deny",
      replayProtection: "timestamp-and-nonce",
      bodyIntegrity: "required",
    },
    authorization: {
      targetAllowlist: "required",
      failureMode: "deny",
    },
    abusePrevention: {
      allowedPorts: [25],
      privateAddressTargets: "deny",
      dnsRebindingProtection: "resolve-and-pin",
      openRelayTesting: "forbidden",
      arbitraryCommands: "forbidden",
    },
  });
});

function request(): SmtpProbeRequestV1 {
  return {
    version: SMTP_PROBE_CONTRACT_VERSION,
    requestId: "00000000-0000-4000-8000-000000000001",
    target: {
      policyDomain: "example.invalid",
      mxHost: "mx.example.invalid",
      port: 25,
    },
    clientHelloName: "probe.example.invalid",
    tlsaRecords: [
      {
        usage: 3,
        selector: 1,
        matchingType: 1,
        associationData: "ab".repeat(32),
      },
    ],
  };
}

function probeResult(): SmtpProbeResultV1 {
  return {
    version: SMTP_PROBE_CONTRACT_VERSION,
    requestId: request().requestId,
    target: request().target,
    status: "completed",
    startedAt: "2026-08-18T03:00:00.000Z",
    completedAt: "2026-08-18T03:00:01.000Z",
    starttls: {
      advertised: true,
      negotiated: true,
      replyCode: 220,
      failure: null,
    },
    tls: {
      version: "TLSv1.3",
      cipher: "TLS_SYNTHETIC_WITH_EXAMPLE",
      peerNameMatched: true,
      peerCertificates: [
        {
          position: 0,
          subject: "CN=mx.example.invalid",
          issuer: "CN=Synthetic Issuer",
          serialNumber: "01",
          notBefore: "2026-08-01T00:00:00.000Z",
          notAfter: "2026-09-18T00:00:00.000Z",
          sha256Fingerprint: "cd".repeat(32),
          spkiSha256: "ef".repeat(32),
        },
      ],
      leafExpiresAt: "2026-09-18T00:00:00.000Z",
    },
    tlsa: {
      status: "matched",
      dnssecValidated: true,
      matchedRecordIndexes: [0],
      detail: null,
    },
    error: null,
  };
}

function authorizer(
  overrides: Partial<{ tenantId: string; policyDomain: string }> = {},
): SmtpProbeAuthorizer {
  return {
    authorize: () =>
      Promise.resolve({
        status: "authorized",
        tenantId: overrides.tenantId ?? "tenant-one",
        policyDomain: overrides.policyDomain ?? request().target.policyDomain,
      }),
  };
}
