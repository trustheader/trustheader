import { describe, expect, it, vi } from "vitest";

import {
  issueRelayCredential,
  type RelayCredential,
  type RelayCredentialStore,
  type RelayDeliveryFailureReason,
  type RelayReportProof,
  type RelaySendAttempt,
} from "../../../src/features/relay";
import {
  admitAggregateReportProof,
  RELAY_PROOF_ATTACHMENT_LIMIT_BYTES,
} from "../../../src/features/relay/proof-correlation";
import { parseAggregateReport } from "../../../src/ingest/parse";

describe("relay aggregate-report proof correlation", () => {
  it("invokes the platform UUID fallback with its Crypto receiver", async () => {
    const uuid = "00000000-0000-4000-8000-000000000099";
    const randomUUID = vi.spyOn(crypto, "randomUUID").mockImplementation(function (this: Crypto) {
      if (this !== crypto) throw new TypeError("Crypto receiver is required");
      return uuid;
    });
    try {
      const store = new ProofStore();
      const issued = await issue(store);
      const result = await admitAggregateReportProof({
        store,
        presentedCredential: issued.presentedCredential,
        relayFromAddress: "relay@sender.example.invalid",
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });

      expect(result).toMatchObject({
        outcome: "accepted",
        grant: { proofId: `proof-${uuid}` },
      });
    } finally {
      randomUUID.mockRestore();
    }
  });

  it("generates a bounded RFC 9990 attachment and records only its expected external identity", async () => {
    const store = new ProofStore();
    const issued = await issue(store);
    const result = await admitAggregateReportProof({
      store,
      presentedCredential: issued.presentedCredential,
      relayFromAddress: "relay@sender.example.invalid",
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      randomUUID: () => "00000000-0000-4000-8000-000000000001",
    });

    expect(result.outcome).toBe("accepted");
    if (result.outcome !== "accepted") return;
    expect(result.grant.expectedExternalReportId).toBe(
      "relay-proof-00000000-0000-4000-8000-000000000001",
    );
    expect(result.grant.attachment.content).toContain(
      `<report_id>${result.grant.expectedExternalReportId}</report_id>`,
    );
    expect(result.grant.attachment.content).toContain("<record>");
    expect(parseAggregateReport(result.grant.attachment.content)).toMatchObject({
      ok: true,
      schemaGeneration: "rfc9990",
    });
    expect(
      new TextEncoder().encode(result.grant.attachment.content).byteLength,
    ).toBeLessThanOrEqual(RELAY_PROOF_ATTACHMENT_LIMIT_BYTES);
    expect(store.proofs).toEqual([
      expect.objectContaining({
        sendId: result.sendId,
        expectedExternalReportId: result.grant.expectedExternalReportId,
      }),
    ]);
    // Correlation says what future ingest may join. It says nothing about a
    // binding result or receiver delivery before the relay Worker sends.
    expect(store.attempts.at(-1)).toMatchObject({
      outcome: "accepted",
      reason: "admitted",
    });
  });

  it("ignores caller-shaped report, recipient, and attachment values", async () => {
    const store = new ProofStore();
    const issued = await issue(store);
    const input = {
      store,
      presentedCredential: issued.presentedCredential,
      relayFromAddress: "relay@sender.example.invalid",
      randomUUID: () => "00000000-0000-4000-8000-000000000002",
      reportId: "caller-controlled",
      destination: "attacker@example.invalid",
      attachment: "<hostile />",
    };

    const result = await admitAggregateReportProof(input);

    expect(result.outcome).toBe("accepted");
    if (result.outcome !== "accepted") return;
    expect(result.grant.expectedExternalReportId).not.toBe("caller-controlled");
    expect(result.grant.to).toBe("operator@example.invalid");
    expect(result.grant.attachment.content).not.toContain("<hostile />");
  });

  it("requires one unambiguous allowlisted destination", async () => {
    const store = new ProofStore();
    const issued = await issue(store, ["operator@example.invalid", "second@example.invalid"]);

    await expect(
      admitAggregateReportProof({
        store,
        presentedCredential: issued.presentedCredential,
        relayFromAddress: "relay@sender.example.invalid",
      }),
    ).resolves.toEqual({ outcome: "rejected-policy", sendId: null });
    expect(store.proofs).toEqual([]);
  });
});

async function issue(store: ProofStore, envelopeAllowlist = ["operator@example.invalid"]) {
  return issueRelayCredential({
    store,
    tenantId: "tenant-a",
    fromDomain: "sender.example.invalid",
    envelopeAllowlist,
    rateLimitPerMinute: 5,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    fillRandom: (bytes) => bytes.fill(bytes.byteLength === 16 ? 1 : 2),
  });
}

class ProofStore implements RelayCredentialStore {
  readonly credentials = new Map<string, RelayCredential>();
  readonly attempts: RelaySendAttempt[] = [];
  readonly proofs: RelayReportProof[] = [];
  async create(credential: RelayCredential): Promise<void> {
    this.credentials.set(credential.credentialId, credential);
  }
  async find(_tenantId: string, credentialId: string): Promise<RelayCredential | null> {
    return this.credentials.get(credentialId) ?? null;
  }
  async findByCredentialId(credentialId: string): Promise<RelayCredential | null> {
    return this.credentials.get(credentialId) ?? null;
  }
  async list(): Promise<readonly RelayCredential[]> {
    return [...this.credentials.values()];
  }
  async revoke(): Promise<boolean> {
    return false;
  }
  async reserveSend(input: RelaySendAttempt): Promise<boolean> {
    this.attempts.push(input);
    return true;
  }
  async recordSend(input: RelaySendAttempt): Promise<void> {
    this.attempts.push(input);
  }
  async completeSend(
    _tenantId: string,
    _sendId: string,
    _outcome: "delivered" | "delivery-failed",
    _reason: "delivered" | RelayDeliveryFailureReason,
    _at: string,
    _providerMessageId: string | null,
  ): Promise<void> {}
  async recordReportProof(input: RelayReportProof): Promise<void> {
    this.proofs.push(input);
  }
}
