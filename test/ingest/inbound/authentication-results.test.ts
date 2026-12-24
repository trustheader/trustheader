import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  AUTHENTICATION_EVALUATED_BY_LABEL,
  AUTHENTICATION_UNVERIFIED_PROVENANCE,
  AuthenticationHeaderError,
  parseAuthenticationEvidence,
} from "../../../src/ingest/inbound/authentication-results";
import { persistInboundCopyMessage } from "../../../src/ingest/inbound/queue";
import type { InboundCopyMessage } from "../../../src/ingest/inbound/types";

function provisionalFixture(name: string): string {
  const lines = readFileSync(`test/fixtures/ingest/${name}`, "utf8").trim().split(/\r?\n/);
  expect(lines[0]).toMatch(/^# provisional:/);
  return lines
    .slice(1)
    .join(" ")
    .replace(/^Authentication-Results:\s*/i, "");
}

describe("RFC 8601 Authentication-Results", () => {
  it("parses a conformant authserv-id and registered results", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [
          "receiver.invalid; spf=pass smtp.mailfrom=sender.invalid; dkim=fail header.d=sender.invalid",
        ],
      },
      { dialect: "rfc8601" },
    );

    expect(
      parsed.observations.map(({ method, result, resultClass }) => ({
        method,
        result,
        resultClass,
      })),
    ).toEqual([
      { method: "spf", result: "pass", resultClass: "registered" },
      { method: "dkim", result: "fail", resultClass: "registered" },
    ]);
    expect(parsed.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          evaluatedBy: { label: AUTHENTICATION_EVALUATED_BY_LABEL, identifier: "receiver.invalid" },
          provenance: AUTHENTICATION_UNVERIFIED_PROVENANCE,
        }),
      ]),
    );
    expect(parsed.observations[0]?.identityProperties).toEqual([
      { ptype: "smtp", property: "mailfrom", identityDomain: "sender.invalid" },
    ]);
    expect(parsed.observations[1]?.identityProperties).toEqual([
      { ptype: "header", property: "d", identityDomain: "sender.invalid" },
    ]);
  });

  it("retains ordered identity property names without changing the compatibility projection", () => {
    const [observation] = parseAuthenticationEvidence(
      {
        authenticationResults: [
          "receiver.invalid; dmarc=pass smtp.helo=first.invalid header.from=sender.invalid smtp.mailfrom=last.invalid header.from=invalid@",
        ],
      },
      { dialect: "rfc8601" },
    ).observations;

    expect(observation?.identityProperties).toEqual([
      { ptype: "smtp", property: "helo", identityDomain: "first.invalid" },
      { ptype: "header", property: "from", identityDomain: "sender.invalid" },
      { ptype: "smtp", property: "mailfrom", identityDomain: "last.invalid" },
      { ptype: "header", property: "from", identityDomain: null },
    ]);
    expect(observation?.identityDomain).toBe("last.invalid");
  });

  it("rejects a missing authserv-id in conformant and Google modes", () => {
    for (const dialect of ["rfc8601", "google-provisional"] as const) {
      expect(() =>
        parseAuthenticationEvidence({ authenticationResults: ["spf=pass"] }, { dialect }),
      ).toThrow(AuthenticationHeaderError);
    }
  });

  it("classifies the RFC 8601 SPF policy result as registered", () => {
    const [observation] = parseAuthenticationEvidence(
      { authenticationResults: ["receiver.invalid; spf=policy smtp.mailfrom=sender.invalid"] },
      { dialect: "rfc8601" },
    ).observations;

    expect(observation).toMatchObject({
      method: "spf",
      result: "policy",
      resultClass: "registered",
    });
  });
});

describe("named provisional receiver dialects", () => {
  it("handles each documented Microsoft deviation explicitly", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [
          provisionalFixture("provisional-microsoft-authentication-results.txt"),
        ],
      },
      { dialect: "microsoft-365-provisional" },
    );

    expect(parsed.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: "dmarc",
          result: "bestguesspass",
          resultClass: "receiver-extension",
          action: "none",
          deviations: expect.arrayContaining(["missing-authserv-id", "bare-action-property"]),
        }),
        expect.objectContaining({
          method: "compauth",
          result: "pass",
          resultClass: "receiver-extension",
          reasonCode: "109",
        }),
        expect.objectContaining({
          method: "dmarc",
          evaluatedBy: {
            label: AUTHENTICATION_EVALUATED_BY_LABEL,
            identifier: "protection.outlook.com",
          },
          deviations: expect.arrayContaining(["interleaved-authserv-id"]),
        }),
      ]),
    );
  });

  it("does not label an arbitrary unknown method as a documented receiver extension", () => {
    const [observation] = parseAuthenticationEvidence(
      { authenticationResults: ["receiver.invalid; invented=pass"] },
      { dialect: "microsoft-365-provisional" },
    ).observations;

    expect(observation).toMatchObject({
      method: "invented",
      result: "pass",
      resultClass: "unregistered-extension",
      deviations: [],
    });
  });

  it("retains the documented composite soft-pass as a receiver extension", () => {
    const [observation] = parseAuthenticationEvidence(
      { authenticationResults: ["receiver.invalid; compauth=softpass reason=000"] },
      { dialect: "microsoft-365-provisional" },
    ).observations;

    expect(observation).toMatchObject({
      method: "compauth",
      result: "softpass",
      resultClass: "receiver-extension",
      reasonCode: "000",
      deviations: ["receiver-extension-method"],
    });
  });

  it("does not silently accept the Microsoft deviations in RFC mode", () => {
    expect(() =>
      parseAuthenticationEvidence(
        {
          authenticationResults: [
            provisionalFixture("provisional-microsoft-authentication-results.txt"),
          ],
        },
        { dialect: "rfc8601" },
      ),
    ).toThrow(/missing-authserv-id/);
  });

  it("parses the provisional Google form as conformant without hardcoding its authserv-id", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [
          provisionalFixture("provisional-google-authentication-results.txt"),
        ],
      },
      { dialect: "google-provisional" },
    );
    expect(parsed.observations).toHaveLength(3);
    expect(
      parsed.observations.every((item) => item.evaluatedBy.identifier === "mx.google.com"),
    ).toBe(true);
    expect(parsed.observations.every((item) => item.dialect === "google-provisional")).toBe(true);
    expect(
      parseAuthenticationEvidence(
        { authenticationResults: ["receiver.invalid; spf=pass"] },
        { dialect: "google-provisional" },
      ).observations[0]?.evaluatedBy.identifier,
    ).toBe("receiver.invalid");
  });
});

function realDerivedHeaders(name: string, header: string): string[] {
  const lines = readFileSync(`test/fixtures/ingest/inbound/${name}`, "utf8").trim().split(/\r?\n/);
  expect(lines[0]).toMatch(/^# real-derived:/);
  const prefix = `${header}: `;
  return lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
}

describe("real-derived Microsoft 365 receiver headers", () => {
  const plain = realDerivedHeaders(
    "microsoft-365-authentication-results.txt",
    "Authentication-Results",
  );
  const arc = realDerivedHeaders(
    "microsoft-365-authentication-results.txt",
    "ARC-Authentication-Results",
  );

  it("parses every captured plain form under the Microsoft dialect", () => {
    expect(plain).toHaveLength(3);
    for (const value of plain) {
      const { observations } = parseAuthenticationEvidence(
        { authenticationResults: [value] },
        { dialect: "microsoft-365-provisional" },
      );
      expect(observations.every((item) => item.evaluatedBy.identifier === "mx.microsoft.com")).toBe(
        true,
      );
      expect(observations.flatMap((item) => item.deviations)).not.toContain("missing-authserv-id");
      expect(observations.find((item) => item.method === "dmarc")).toMatchObject({
        result: "pass",
        resultClass: "registered",
        action: "none",
        identityDomain: "sender.example",
        deviations: ["bare-action-property"],
      });
      expect(observations.find((item) => item.method === "compauth")).toMatchObject({
        result: "pass",
        resultClass: "receiver-extension",
        reasonCode: "100",
      });
    }
  });

  it("keeps a second DKIM signature and an unsigned message distinct", () => {
    const [, twoSignatures, unsigned] = plain.map(
      (value) =>
        parseAuthenticationEvidence(
          { authenticationResults: [value ?? ""] },
          { dialect: "microsoft-365-provisional" },
        ).observations,
    );
    expect(
      twoSignatures?.filter((item) => item.method === "dkim").map((item) => item.identityDomain),
    ).toEqual(["sender.example", "esp.example"]);
    expect(unsigned?.find((item) => item.method === "dkim")).toMatchObject({
      result: "none",
      identityDomain: null,
    });
  });

  it("rejects every captured plain form under strict RFC 8601", () => {
    for (const value of plain) {
      expect(() =>
        parseAuthenticationEvidence({ authenticationResults: [value] }, { dialect: "rfc8601" }),
      ).toThrow(/malformed-property/);
    }
  });

  it("parses captured ARC forms only under the Microsoft ARC route policy", () => {
    expect(arc).toHaveLength(2);
    const [unsealed, sealed] = arc.map((value) =>
      parseAuthenticationEvidence(
        { authenticationResults: [], arcAuthenticationResults: [value] },
        { dialect: "rfc8601", arcAuthenticationResults: "rfc8617-microsoft-365" },
      ),
    );
    expect(unsealed?.observations.map((item) => `${item.method}=${item.result}`)).toEqual([
      "spf=none",
      "dmarc=none",
      "dkim=none",
      "arc=none",
    ]);
    expect(sealed?.observations.find((item) => item.method === "dmarc")).toMatchObject({
      result: "pass",
      action: "none",
      deviations: ["bare-action-property"],
    });
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: [], arcAuthenticationResults: [arc[1] ?? ""] },
        { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
      ),
    ).toThrow(/malformed-property/);
  });

  it("ignores identity properties smuggled inside a captured-style comment", () => {
    const { observations } = parseAuthenticationEvidence(
      {
        authenticationResults: [
          "mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.10; dkim=pass header.d=attacker.example) smtp.mailfrom=sender.example;dkim=fail (header.d=attacker.example) header.d=sender.example",
        ],
      },
      { dialect: "microsoft-365-provisional" },
    );
    expect(observations.map((item) => [item.method, item.result, item.identityDomain])).toEqual([
      ["spf", "pass", "sender.example"],
      ["dkim", "fail", "sender.example"],
    ]);
  });

  it("rejects truncated, empty-segment and out-of-range captured forms", () => {
    for (const value of [
      "mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.10",
      "mx.microsoft.com 1; dmarc=pass action=none;;compauth=pass reason=100",
      "mx.microsoft.com 1; compauth=pass reason=1000",
    ]) {
      expect(() =>
        parseAuthenticationEvidence(
          { authenticationResults: [value] },
          { dialect: "microsoft-365-provisional" },
        ),
      ).toThrow(AuthenticationHeaderError);
    }
  });
});

describe("real-derived Google Workspace receiver headers", () => {
  const fixture = "google-workspace-authentication-results.txt";
  const plain = realDerivedHeaders(fixture, "Authentication-Results");
  const [arc] = realDerivedHeaders(fixture, "ARC-Authentication-Results");
  const [receivedSpf] = realDerivedHeaders(fixture, "Received-SPF");
  const providerPlain = plain.filter((value) => value.startsWith("mx.google.com;"));

  it("parses every captured provider form as conformant RFC 8601", () => {
    expect(providerPlain).toHaveLength(3);
    for (const value of providerPlain) {
      const { observations } = parseAuthenticationEvidence(
        { authenticationResults: [value] },
        { dialect: "rfc8601" },
      );
      expect(observations.every((item) => item.evaluatedBy.identifier === "mx.google.com")).toBe(
        true,
      );
      expect(observations.flatMap((item) => item.deviations)).toEqual([]);
      expect(observations.find((item) => item.method === "dmarc")).toMatchObject({
        result: "pass",
        resultClass: "registered",
        identityDomain: "sender.example",
      });
    }
  });

  it("keeps the non-registry dara method as an unregistered extension", () => {
    const { observations } = parseAuthenticationEvidence(
      { authenticationResults: [providerPlain[1] ?? ""] },
      { dialect: "rfc8601" },
    );
    expect(observations.find((item) => item.method === "dara")).toMatchObject({
      result: "neutral",
      resultClass: "unregistered-extension",
    });
    expect(observations.find((item) => item.method === "dkim")?.identityDomain).toBe(
      "sender.example",
    );
  });

  it("rejects the captured upstream submission-hop form", () => {
    const [upstream] = plain.filter((value) => !value.startsWith("mx.google.com;"));
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: [upstream ?? ""] },
        { dialect: "rfc8601" },
      ),
    ).toThrow(/unsupported-authres-version/);
  });

  it("parses the captured ARC and Received-SPF forms", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [],
        arcAuthenticationResults: [arc ?? ""],
        receivedSpf: [receivedSpf ?? ""],
      },
      { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
    );
    expect(
      parsed.observations.map((item) => `${item.sourceHeader}:${item.method}=${item.result}`),
    ).toEqual([
      "received-spf:spf=pass",
      "arc-authentication-results:dkim=pass",
      "arc-authentication-results:arc=pass",
      "arc-authentication-results:spf=pass",
      "arc-authentication-results:dmarc=pass",
    ]);
  });
});

describe("RFC 7208 Received-SPF", () => {
  it("extracts the registered result and receiver while discarding arbitrary detail", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [],
        receivedSpf: [
          "softfail (synthetic explanation); receiver=receiver.invalid; client-ip=192.0.2.10; envelope-from=sender.invalid",
        ],
      },
      { dialect: "rfc8601" },
    );
    expect(parsed.observations).toEqual([
      expect.objectContaining({
        sourceHeader: "received-spf",
        method: "spf",
        result: "softfail",
        resultClass: "registered",
        evaluatedBy: { label: AUTHENTICATION_EVALUATED_BY_LABEL, identifier: "receiver.invalid" },
      }),
    ]);
    expect(JSON.stringify(parsed)).not.toContain("192.0.2.10");
  });
});

describe("RFC 8617 ARC advisory evidence", () => {
  it("requires cryptographic trust-anchor validation before naming a sealing domain", () => {
    const input = {
      authenticationResults: [],
      arcAuthenticationResults: ["i=1; relay.invalid; dkim=pass header.d=sender.invalid"],
      arcSeals: [
        "i=1; a=rsa-sha256; cv=none; d=first-relay.invalid; s=arc; b=synthetic",
        "i=2; a=rsa-sha256; cv=pass; d=relay.invalid; s=arc; b=synthetic",
      ],
    };

    expect(
      parseAuthenticationEvidence(input, {
        dialect: "rfc8601",
        arcAuthenticationResults: "rfc8617",
      }).arcExplanation,
    ).toBeNull();

    const parsed = parseAuthenticationEvidence(
      {
        ...input,
        arcValidation: {
          status: "pass",
          cryptographicallyVerified: true,
          trustAnchor: "relay.invalid",
        },
      },
      { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
    );
    expect(parsed.arcExplanation).toEqual({
      kind: "advisory-failure-explanation",
      sealingDomain: "relay.invalid",
      instance: 2,
      provenance: AUTHENTICATION_UNVERIFIED_PROVENANCE,
      trustEffect: "none",
    });
    expect(parsed.observations[0]).toEqual(
      expect.objectContaining({
        sourceHeader: "arc-authentication-results",
        provenance: AUTHENTICATION_UNVERIFIED_PROVENANCE,
      }),
    );
  });

  it("accepts a cryptographically validated single-set chain whose first cv is none", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [],
        arcSeals: ["i=1; a=rsa-sha256; cv=none; d=relay.invalid; s=arc; b=synthetic"],
        arcValidation: {
          status: "pass",
          cryptographicallyVerified: true,
          trustAnchor: "relay.invalid",
        },
      },
      { dialect: "rfc8601" },
    );

    expect(parsed.arcExplanation).toMatchObject({
      sealingDomain: "relay.invalid",
      instance: 1,
      trustEffect: "none",
    });
  });

  it("rejects invalid cv sequencing, duplicate seal tags and trust-anchor mismatch", () => {
    const parse = (arcSeals: readonly string[], trustAnchor = "relay.invalid") =>
      parseAuthenticationEvidence(
        {
          authenticationResults: [],
          arcSeals,
          arcValidation: { status: "pass", cryptographicallyVerified: true, trustAnchor },
        },
        { dialect: "rfc8601" },
      );

    expect(() =>
      parse(["i=1; a=rsa-sha256; cv=pass; d=relay.invalid; s=arc; b=synthetic"]),
    ).toThrow(/malformed-arc-chain/);
    expect(() =>
      parse(["i=1; a=rsa-sha256; cv=none; cv=pass; d=relay.invalid; s=arc; b=synthetic"]),
    ).toThrow(/malformed-arc-seal/);
    expect(() =>
      parse(["i=1; a=rsa-sha256; cv=none; d=relay.invalid; s=arc; b=synthetic"], "other.invalid"),
    ).toThrow(/arc-trust-anchor-mismatch/);
  });

  it("treats reported cv fail as no usable chain", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [],
        arcSeals: ["i=1; a=rsa-sha256; cv=fail; d=relay.invalid; s=arc; b=synthetic"],
      },
      { dialect: "rfc8601" },
    );
    expect(parsed.arcExplanation).toBeNull();
  });

  it("rejects an empty RFC 8617 payload segment", () => {
    expect(() =>
      parseAuthenticationEvidence(
        {
          authenticationResults: [],
          arcAuthenticationResults: ["i=1; relay.invalid; dkim=pass;"],
        },
        { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
      ),
    ).toThrow(/malformed-arc-authentication-results/);
  });
});

describe("hostile header bounds and provenance", () => {
  it("never upgrades a forged pass assertion", () => {
    const parsed = parseAuthenticationEvidence(
      { authenticationResults: ["forged.invalid; dkim=pass header.d=sender.invalid"] },
      { dialect: "rfc8601" },
    );
    expect(parsed.observations[0]).toEqual(
      expect.objectContaining({
        result: "pass",
        provenance: "unverified-channel",
        evaluatedBy: {
          label: "evaluated-by-the-receiving-infrastructure",
          identifier: "forged.invalid",
        },
      }),
    );
  });

  it("rejects header count, byte, result and comment-depth exhaustion", () => {
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: ["receiver.invalid; spf=pass", "receiver.invalid; dkim=pass"] },
        { dialect: "rfc8601", limits: { headerCount: 1 } },
      ),
    ).toThrow(/header-count-exceeded/);
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: [`receiver.invalid; spf=pass reason=${"x".repeat(64)}`] },
        { dialect: "rfc8601", limits: { headerBytes: 32 } },
      ),
    ).toThrow(/header-bytes-exceeded/);
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: ["receiver.invalid; spf=pass; dkim=pass"] },
        { dialect: "rfc8601", limits: { resultCount: 1 } },
      ),
    ).toThrow(/result-count-exceeded/);
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: ["receiver.invalid; spf=pass (((nested)))"] },
        { dialect: "rfc8601", limits: { commentDepth: 2 } },
      ),
    ).toThrow(/comment-depth-exceeded/);
  });

  it("rejects malformed quoted strings instead of accepting a partial verdict", () => {
    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: ['receiver.invalid; spf=pass reason="unterminated'] },
        { dialect: "rfc8601" },
      ),
    ).toThrow(/malformed-header/);
  });

  it("parses 100-backslash Authentication-Results inputs in linear time without ReDoS", () => {
    const adversarial = `receiver.invalid; spf=pass x="a\\" reason="${"\\".repeat(100)}x`;
    const started = performance.now();
    const parsed = parseAuthenticationEvidence(
      { authenticationResults: [adversarial] },
      { dialect: "rfc8601" },
    );
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(50);
    expect(parsed.observations).toHaveLength(1);
    expect(parsed.observations[0]).toMatchObject({ method: "spf", result: "pass" });
  });

  it("preserves escaped quotes inside quoted property values without corrupting later properties", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [
          'receiver.invalid; spf=pass reason="quoted \\"text\\" \\\\ end" smtp.mailfrom=sender.invalid',
        ],
      },
      { dialect: "rfc8601" },
    );

    expect(parsed.observations).toHaveLength(1);
    expect(parsed.observations[0]?.identityDomain).toBe("sender.invalid");
  });

  it("classifies method names matching Object.prototype properties as unregistered extensions", () => {
    for (const methodName of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
      for (const dialect of ["rfc8601", "microsoft-365-provisional"] as const) {
        const parsed = parseAuthenticationEvidence(
          { authenticationResults: [`receiver.invalid; ${methodName}=pass`] },
          { dialect },
        );
        expect(parsed.observations).toEqual([
          expect.objectContaining({
            method: methodName.toLowerCase(),
            result: "pass",
            resultClass: "unregistered-extension",
            deviations: [],
          }),
        ]);
      }
    }

    const arcParsed = parseAuthenticationEvidence(
      {
        authenticationResults: [],
        arcAuthenticationResults: ["i=1; relay.invalid; constructor=pass"],
      },
      { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
    );
    expect(arcParsed.observations).toEqual([
      expect.objectContaining({
        sourceHeader: "arc-authentication-results",
        method: "constructor",
        result: "pass",
        resultClass: "unregistered-extension",
      }),
    ]);

    expect(() =>
      parseAuthenticationEvidence(
        { authenticationResults: ["receiver.invalid; __proto__=pass"] },
        { dialect: "rfc8601" },
      ),
    ).toThrow(AuthenticationHeaderError);
  });

  it("persists an inbound copy with an unregistered Object.prototype method name", async () => {
    const message: InboundCopyMessage = {
      kind: "inbound-copy",
      receiptId: "receipt-synthetic",
      tenantId: "tenant-synthetic",
      receivingChannelId: "a".repeat(32),
      correspondent: { senderDomain: "source.invalid" },
      receivedAt: "2026-08-24T12:00:00.000Z",
      classification: "dual-delivery",
      headers: {
        senderDomain: "source.invalid",
        recipientDomains: ["tenant.invalid"],
        authenticationResults: ["receiver.invalid; constructor=pass"],
        receivedSpf: [],
        arcAuthenticationResults: [],
        arcSeals: [],
        listIdDomains: [],
      },
      authenticationEvidencePolicy: "rfc8601-only",
      verdictProvenance: "unverified-channel",
    };
    const batch = vi.fn(async () => undefined);
    const prepare = vi.fn(() => ({ bind: vi.fn(() => ({})) }));
    const markReceiptObserved = vi.fn(async () => undefined);

    await persistInboundCopyMessage({ batch, prepare } as never, message, {
      markReceiptObserved,
    });

    expect(batch).toHaveBeenCalledOnce();
    expect(markReceiptObserved).toHaveBeenCalledExactlyOnceWith(
      message.tenantId,
      message.receivingChannelId,
      message.receivedAt,
    );
  });
});
