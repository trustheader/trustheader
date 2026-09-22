import { describe, expect, it, vi } from "vitest";

import { writeInboundEvidence } from "../../../src/ingest/inbound/repository";
import {
  INBOUND_COPY_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCopyMessage,
} from "../../../src/ingest/inbound/types";

describe("inbound evidence repository", () => {
  it("writes only tenant-bound, domain-level evidence", async () => {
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
    const message: InboundCopyMessage = {
      kind: INBOUND_COPY_KIND,
      receiptId: "receipt-synthetic",
      tenantId: "tenant-a",
      receivingChannelId: "a".repeat(32),
      correspondent: {
        senderDomain: "source.invalid",
        envelopeSenderHmac: "a".repeat(64),
        headerFromHmac: "b".repeat(64),
      },
      displayNameMismatch: "mismatch",
      receivedAt: "2026-08-24T12:00:00.000Z",
      classification: "dual-delivery",
      headers: {
        senderDomain: "source.invalid",
        recipientDomains: ["tenant.invalid"],
        authenticationResults: ["forged.invalid; dkim=pass"],
        receivedSpf: [],
        arcAuthenticationResults: [],
        arcSeals: [],
        listIdDomains: ["newsletter.example.invalid"],
      },
      authenticationEvidencePolicy: "rfc8617-arc",
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };

    await writeInboundEvidence(database as never, message, [
      { method: "dkim", result: "pass", provenance: INBOUND_VERDICT_PROVENANCE },
    ]);

    const serialized = JSON.stringify(captured);
    expect(serialized).toContain("source.invalid");
    expect(serialized).toContain("newsletter.example.invalid");
    expect(serialized).toContain("unverified-channel");
    expect(serialized).toContain("envelope_sender_hmac");
    expect(serialized).toContain("header_from_hmac");
    expect(serialized).toContain("display_name_mismatch");
    expect(serialized).toContain("first_contact");
    expect(serialized).not.toContain("forged.invalid");
    expect(serialized).toContain("ON CONFLICT (tenant_id, evidence_id) DO NOTHING");
    expect(serialized).toContain("WHERE NOT EXISTS");
    for (const forbidden of ["body", "subject", "r2_key", "raw_message"]) {
      expect(serialized.toLowerCase()).not.toContain(forbidden);
    }
    expect(database.batch).toHaveBeenCalledOnce();
  });

  it("rejects any verdict that claims trusted provenance before writing", async () => {
    const database = { prepare: vi.fn(), batch: vi.fn() };
    const message: InboundCopyMessage = {
      kind: INBOUND_COPY_KIND,
      receiptId: "receipt-synthetic",
      tenantId: "tenant-a",
      receivingChannelId: "a".repeat(32),
      correspondent: { senderDomain: "source.invalid" },
      receivedAt: "2026-08-24T12:00:00.000Z",
      classification: "dual-delivery",
      headers: {
        senderDomain: "source.invalid",
        recipientDomains: ["tenant.invalid"],
        authenticationResults: [],
        receivedSpf: [],
        arcAuthenticationResults: [],
        arcSeals: [],
        listIdDomains: [],
      },
      authenticationEvidencePolicy: "rfc8617-arc",
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
    await expect(
      writeInboundEvidence(database as never, message, [
        { method: "dkim", result: "pass", provenance: "provider-api" as never },
      ]),
    ).rejects.toThrow("inbound-verdicts-invalid");
    expect(database.prepare).not.toHaveBeenCalled();
  });

  it("makes a duplicate delivery a no-op before the receipt observer retries", async () => {
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return { bind: vi.fn(() => ({})) };
      },
      batch: vi.fn(async () => []),
    };
    const message: InboundCopyMessage = {
      kind: INBOUND_COPY_KIND,
      receiptId: "receipt-synthetic",
      tenantId: "tenant-a",
      receivingChannelId: "a".repeat(32),
      correspondent: { senderDomain: "source.invalid" },
      receivedAt: "2026-08-26T18:28:00.000Z",
      classification: "dual-delivery",
      headers: {
        senderDomain: "source.invalid",
        recipientDomains: [],
        authenticationResults: [],
        receivedSpf: [],
        arcAuthenticationResults: [],
        arcSeals: [],
        listIdDomains: [],
      },
      authenticationEvidencePolicy: "rfc8617-arc",
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };

    await writeInboundEvidence(database as never, message, []);

    expect(statements.join("\n")).toContain("ON CONFLICT (tenant_id, evidence_id) DO NOTHING");
    expect(statements.join("\n")).toContain("WHERE NOT EXISTS");
  });
});
