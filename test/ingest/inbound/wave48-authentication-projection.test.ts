import { describe, expect, it, vi } from "vitest";

import { parseAuthenticationEvidence } from "../../../src/ingest/inbound/authentication-results";
import { writeInboundEvidence } from "../../../src/ingest/inbound/repository";
import {
  INBOUND_COPY_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCopyMessage,
} from "../../../src/ingest/inbound/types";

const message: InboundCopyMessage = {
  kind: INBOUND_COPY_KIND,
  receiptId: "receipt-wave48-synthetic",
  tenantId: "tenant-wave48",
  receivingChannelId: "a".repeat(32),
  correspondent: { senderDomain: "source.invalid" },
  receivedAt: "2026-09-07T10:00:00.000Z",
  classification: "dual-delivery",
  headers: {
    senderDomain: "source.invalid",
    recipientDomains: ["tenant.invalid"],
    authenticationResults: ["receiver.invalid; dkim=pass header.d=source.invalid"],
    receivedSpf: [],
    arcAuthenticationResults: [],
    arcSeals: [],
    listIdDomains: [],
  },
  authenticationEvidencePolicy: "rfc8617-arc",
  verdictProvenance: INBOUND_VERDICT_PROVENANCE,
};

describe("wave 48 Authentication-Results parser and projection", () => {
  it("accepts the RFC 8601 authserv version form and an ARC result with no identity property", () => {
    const versioned = parseAuthenticationEvidence(
      { authenticationResults: ["receiver.invalid 1; spf=pass smtp.mailfrom=source.invalid"] },
      { dialect: "rfc8601" },
    );
    const arcNone = parseAuthenticationEvidence(
      { authenticationResults: [], arcAuthenticationResults: ["i=1; receiver.invalid; arc=none"] },
      { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
    );

    expect(versioned.observations).toEqual([
      expect.objectContaining({ method: "spf", result: "pass" }),
    ]);
    expect(arcNone.observations).toEqual([
      expect.objectContaining({
        sourceHeader: "arc-authentication-results",
        method: "arc",
        result: "none",
      }),
    ]);
  });

  it("keeps a quoted IPv6 extension property out of the malformed path", () => {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: [
          'receiver.invalid; spf=pass smtp.client-ip="2001:db8::1" smtp.mailfrom=source.invalid',
        ],
      },
      { dialect: "rfc8601" },
    );

    expect(parsed.observations).toEqual([
      expect.objectContaining({ method: "spf", result: "pass", identityDomain: "source.invalid" }),
    ]);
  });

  it("persists the bounded plain Authentication-Results projection", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            const statement = { sql, params };
            captured.push(statement);
            return statement;
          },
        };
      },
      batch: vi.fn(async () => []),
    };

    const rawAuthenticationResults = [
      "opaque.invalid; dkim=pass header.d=source.invalid",
      "opaque.invalid; spf=",
    ];
    await writeInboundEvidence(
      database as never,
      {
        ...message,
        headers: { ...message.headers, authenticationResults: rawAuthenticationResults },
      },
      [],
    );

    const insert = captured.find(({ sql }) => sql.includes("INSERT INTO inbound_evidence"));
    const dimensions = JSON.parse(String(insert?.params[5])) as Record<string, unknown>;
    expect(dimensions.authenticationResults).toEqual({
      headerCount: 2,
      verdicts: [
        { method: "dkim", result: "pass", provenance: "unverified-channel" },
        { method: "authentication", result: "malformed", provenance: "unverified-channel" },
      ],
    });
    expect(JSON.stringify(captured)).not.toContain("opaque.invalid");
  });
});
