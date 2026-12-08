import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assertGateClean,
  assertSeededFaultCaught,
  evaluateGateChecks,
  GATE_CHECKS,
  type GateCheckName,
} from "./checks";
import {
  createMiniflareGateHarness,
  type MiniflareGateHarness,
  SEEDED_FAULT_CASES,
} from "./harness";

describe("seeded-fault self-sabotage gate for multi-tenant authz and privacy redaction", () => {
  let harness: MiniflareGateHarness | undefined;

  beforeAll(async () => {
    harness = await createMiniflareGateHarness();
  }, 90_000);

  afterAll(async () => {
    await harness?.dispose();
  });

  function activeHarness(): MiniflareGateHarness {
    if (harness === undefined) {
      throw new Error("Miniflare gate harness was not initialized");
    }
    return harness;
  }

  it("passes cleanly with zero findings on unpatched production handlers against Miniflare", async () => {
    const { observation, provenance } = await activeHarness().runWorld(null);

    // Non-vacuous provenance: every boundary actually executed and produced real tenant-A output.
    expect(provenance.tenantADomainCount).toBe(2);
    expect(provenance.tenantARawReportStatus).toBe(200);
    expect(provenance.operatorAcknowledgeStatus).toBe(200);
    expect(provenance.inboundQueuedCount).toBe(1);
    expect(provenance.inboundQueuedKind).toBe("inbound-copy");
    expect(provenance.inboundAuthenticationResultsCount).toBeGreaterThanOrEqual(1);
    expect(provenance.inboundHasCaptureRequest).toBe(true);
    expect(provenance.mcpDomainsCount).toBe(2);
    expect(provenance.mcpReportsCount).toBeGreaterThanOrEqual(1);
    expect(provenance.mcpSourcesCount).toBeGreaterThanOrEqual(1);
    expect(provenance.mcpAlertsCount).toBeGreaterThanOrEqual(1);

    expect(observation.webhookHeadersPut.status, observation.webhookHeadersPut.body).toBe(200);
    expect(observation.webhookHeadersGet.status, observation.webhookHeadersGet.body).toBe(200);
    expect(observation.alertChannelCreate.status, observation.alertChannelCreate.body).toBe(201);
    expect(observation.alertChannelsGet.status, observation.alertChannelsGet.body).toBe(200);
    expect(observation.relayIssue.status, observation.relayIssue.body).toBe(201);
    expect(observation.relayGet.status, observation.relayGet.body).toBe(200);
    expect(observation.canaries.issuedRelayCredential).toMatch(
      /^relay\.[0-9a-f]{32}\.[0-9a-f]{64}$/u,
    );
    expect(observation.canaries.persistedRelaySecretHash).toMatch(/^[0-9a-f]{64}$/u);

    const results = evaluateGateChecks(observation);
    assertGateClean(results);
  }, 60_000);

  it("covers every gate check with at least one seeded fault", () => {
    const covered = new Set<GateCheckName>();
    for (const faultCase of SEEDED_FAULT_CASES) {
      for (const [check, subjects] of Object.entries(faultCase.expected)) {
        if (subjects !== undefined && subjects.length > 0) {
          covered.add(check as GateCheckName);
        }
      }
    }
    expect([...covered].sort()).toEqual([...GATE_CHECKS].sort());
  });

  it.each(SEEDED_FAULT_CASES)(
    "kills seeded fault $id ($boundary): $description",
    async (faultCase) => {
      const { observation } = await activeHarness().runWorld(faultCase.id);
      const results = evaluateGateChecks(observation);
      assertSeededFaultCaught(faultCase.id, faultCase.expected, results);
    },
    60_000,
  );

  it("fails immediately with a diagnostic naming the unkilled fault when a guard check is weakened", async () => {
    const tenantFault = SEEDED_FAULT_CASES.find((item) => item.id === "d1-read-cross-tenant-bleed");
    const redactionFault = SEEDED_FAULT_CASES.find(
      (item) => item.id === "redaction-webhook-header-leak",
    );
    expect(tenantFault).toBeDefined();
    expect(redactionFault).toBeDefined();
    if (tenantFault === undefined || redactionFault === undefined) return;

    const tenantRun = await activeHarness().runWorld(tenantFault.id);
    const tenantResults = evaluateGateChecks(tenantRun.observation);
    // Simulate removing or weakening the tenant-read-isolation guard assertion.
    const weakenedTenantResults = { ...tenantResults, "tenant-read-isolation": [] };
    expect(() =>
      assertSeededFaultCaught(tenantFault.id, tenantFault.expected, weakenedTenantResults),
    ).toThrow(
      /Unkilled or misclassified seeded fault "d1-read-cross-tenant-bleed"[\s\S]*tenant-read-isolation/u,
    );

    const redactionRun = await activeHarness().runWorld(redactionFault.id);
    const redactionResults = evaluateGateChecks(redactionRun.observation);
    // Simulate removing or weakening the redaction-secrets-and-headers guard assertion.
    const weakenedRedactionResults = { ...redactionResults, "redaction-secrets-and-headers": [] };
    expect(() =>
      assertSeededFaultCaught(redactionFault.id, redactionFault.expected, weakenedRedactionResults),
    ).toThrow(
      /Unkilled or misclassified seeded fault "redaction-webhook-header-leak"[\s\S]*redaction-secrets-and-headers/u,
    );
  }, 90_000);
});
