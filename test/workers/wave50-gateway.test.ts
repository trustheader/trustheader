import { describe, expect, it, vi } from "vitest";

import type { DomainDnsSnapshot } from "../../src/domains/snapshot";
import { assessInboundEvidence } from "../../src/features/inbound/verdict-quality";
import { resolveTrustedInboundMxObservation } from "../../src/workers/processor";

const tenantId = "tenant-wave50";
const receivingDomain = "receiving.example.invalid";
const mailboxDomain = "mx.mailbox.example.invalid";
const gatewayDomain = "edge.gateway.example.invalid";
const now = "2026-09-08T12:00:00.000Z";

describe("Wave 50 inbound receiving-route quality", () => {
  it("classifies a direct trusted mailbox route as assessable", async () => {
    const quality = await resolveQuality({
      route: route(),
      snapshot: mxSnapshot(mailboxDomain),
    });

    expect(quality).toMatchObject({
      status: "assessable",
      reason: null,
      scoreable: true,
      exclusion: { fromScores: false, fromRates: false, visible: true },
    });
  });

  it("excludes an unapproved gateway route and gives gateway remediation", async () => {
    const quality = await resolveQuality({
      route: route(),
      snapshot: mxSnapshot(gatewayDomain),
    });

    expect(quality).toMatchObject({
      status: "not-assessable",
      reason: "gateway-in-path",
      scoreable: false,
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });
    expect(quality.remediation).toContain("approved gateway");
  });

  it("keeps a missing receiving-route configuration distinct from a DNS failure", async () => {
    const quality = await resolveQuality({ route: null, snapshot: null });

    expect(quality).toMatchObject({
      status: "unavailable",
      reason: "receiving-route-unavailable",
      scoreable: false,
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });
    expect(quality.remediation).toContain("receiving route");
    expect(quality.remediation).not.toContain("DNS");
  });
});

async function resolveQuality({
  route: configuredRoute,
  snapshot,
}: {
  readonly route: ReturnType<typeof route> | null;
  readonly snapshot: DomainDnsSnapshot | null;
}) {
  const routes = { loadReceivingRoute: vi.fn(() => Promise.resolve(configuredRoute)) };
  const snapshots = { latest: vi.fn(() => Promise.resolve(snapshot)) };
  const trustedMxObservation = await resolveTrustedInboundMxObservation(
    tenantId,
    configuredRoute === null ? null : "a".repeat(32),
    routes,
    snapshots,
    now,
  );
  return assessInboundEvidence({
    trustedMxObservation,
    headers: { authenticationResults: [`${mailboxDomain}; dmarc=pass`] },
  });
}

function route() {
  return {
    channelId: "a".repeat(32),
    receivingDomain,
    expectedMailboxDomains: [mailboxDomain],
    approvedGatewayDomains: [],
    updatedAt: now,
  };
}

function mxSnapshot(host: string): DomainDnsSnapshot {
  return {
    id: "synthetic-wave50-snapshot",
    tenantId,
    domain: receivingDomain,
    observedAt: "2026-09-08T11:00:00.000Z",
    trigger: "scheduled",
    records: [
      {
        recordKind: "mx",
        lookupName: receivingDomain,
        recordType: "MX",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: `10 ${host}.`,
        preference: 10,
        errorCode: null,
      },
    ],
  };
}
