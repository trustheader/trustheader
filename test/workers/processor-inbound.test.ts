import { describe, expect, it, vi } from "vitest";

import type { DomainDnsSnapshot } from "../../src/domains/snapshot";
import {
  resolveInboundRdapRegistration,
  resolveTrustedInboundMxObservation,
} from "../../src/workers/processor";

describe("processor inbound enrichment wiring", () => {
  it("projects only the bounded RDAP registration date", async () => {
    const lookup = vi.fn(async () => ({
      registeredAt: "2026-08-01T00:00:00.000Z",
      expiryAt: "2027-08-01T00:00:00.000Z",
      lockCodes: ["client transfer prohibited"],
      nameservers: ["ns1.example.invalid"],
      registrantHandle: "do-not-persist",
      delegationSigned: true,
      rdapUrl: "https://rdap.example.invalid/domain/sender.invalid",
    }));

    await expect(resolveInboundRdapRegistration({ lookup }, "sender.invalid")).resolves.toEqual({
      source: "rdap",
      registeredAt: "2026-08-01T00:00:00.000Z",
    });
  });

  it("fails open when RDAP registration enrichment is unavailable", async () => {
    const lookup = vi.fn(async () => {
      throw new Error("registry unavailable");
    });

    await expect(resolveInboundRdapRegistration({ lookup }, "sender.invalid")).resolves.toBeNull();
  });

  it("composes verdict quality only from the tenant-bound receiving route and its snapshot", async () => {
    const snapshot: DomainDnsSnapshot = {
      id: "snapshot-a",
      tenantId: "tenant-a",
      domain: "tenant.example.invalid",
      observedAt: "2026-09-04T00:00:00.000Z",
      trigger: "scheduled",
      records: [
        {
          recordKind: "mx",
          lookupName: "tenant.example.invalid",
          recordType: "MX",
          selectorKey: "",
          answerIndex: 0,
          state: "present",
          value: "10 mx.mailbox.example.invalid.",
          preference: 10,
          errorCode: null,
        },
      ],
    };
    const routes = {
      loadReceivingRoute: vi.fn(() =>
        Promise.resolve({
          channelId: "a".repeat(32),
          receivingDomain: "tenant.example.invalid",
          expectedMailboxDomains: ["mx.mailbox.example.invalid"],
          approvedGatewayDomains: [],
          updatedAt: "2026-09-04T00:00:00.000Z",
        }),
      ),
    };
    const snapshots = { latest: vi.fn(() => Promise.resolve(snapshot)) };

    await expect(
      resolveTrustedInboundMxObservation(
        "tenant-a",
        "a".repeat(32),
        routes,
        snapshots,
        "2026-09-04T01:00:00.000Z",
      ),
    ).resolves.toMatchObject({
      status: "available",
      tenantId: "tenant-a",
      receivingDomain: "tenant.example.invalid",
      hosts: ["mx.mailbox.example.invalid"],
    });
    expect(snapshots.latest).toHaveBeenCalledWith("tenant-a", "tenant.example.invalid");
  });

  it("fails closed when the tenant has no receiving route", async () => {
    const routes = { loadReceivingRoute: vi.fn(() => Promise.resolve(null)) };
    const snapshots = { latest: vi.fn() };

    await expect(
      resolveTrustedInboundMxObservation(
        "tenant-a",
        null,
        routes,
        snapshots,
        "2026-09-04T01:00:00.000Z",
      ),
    ).resolves.toMatchObject({
      status: "unavailable",
      unavailableReason: "receiving-domain-unavailable",
    });
    expect(snapshots.latest).not.toHaveBeenCalled();
  });
});
