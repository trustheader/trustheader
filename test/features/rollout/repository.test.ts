import { describe, expect, it, vi } from "vitest";
import type { DomainDnsSnapshotStore } from "../../../src/data/domain-snapshots";
import type { MonitoredDomainStore } from "../../../src/data/domains";
import {
  buildRolloutRemediationEvidence,
  createRolloutRepository,
  type RolloutRepositoryDependencies,
} from "../../../src/features/rollout/repository";

describe("rollout repository", () => {
  it("derives stage age from stored policy history instead of the latest refresh", async () => {
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: () =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [],
        }),
      loadReportObservations: () => Promise.resolve([]),
      loadPolicyHistory: () =>
        Promise.resolve([
          {
            record: "v=DMARC1; p=reject",
            observedAt: "2026-06-01T00:00:00.000Z",
          },
          {
            record: "v=DMARC1; p=none",
            observedAt: "2026-07-01T00:00:00.000Z",
          },
        ]),
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });
    expect((await repository.load("tenant-a"))[0]?.currentStage).toMatchObject({
      enteredAt: "2026-07-01T00:00:00.000Z",
      daysInStage: 50,
    });
  });

  it("recommends monitoring with the configured central token address only for confirmed absence", async () => {
    const domains = domainsStore();
    const originalDomain = (await domains.list("tenant-a"))[0];
    if (originalDomain === undefined) throw new Error("fixture domain missing");
    domains.list = () => Promise.resolve([{ ...originalDomain, report_token: "a".repeat(48) }]);
    const snapshots = snapshotStore();
    const originalSnapshot = await snapshots.latest("tenant-a", "example.invalid");
    if (originalSnapshot === null) throw new Error("fixture snapshot missing");
    snapshots.latest = () =>
      Promise.resolve({
        ...originalSnapshot,
        records: originalSnapshot.records.map((record) => ({
          ...record,
          state: "absent" as const,
          value: null,
        })),
      });
    const repository = createRolloutRepository({
      domains,
      snapshots,
      reportingDomain: "reports.example.invalid",
      loadInventory: () =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [],
        }),
      loadReportObservations: () => Promise.resolve([]),
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });
    const result = (await repository.load("tenant-a"))[0];
    if (result === undefined) throw new Error("fixture assessment missing");
    expect(result.nextStep).toMatchObject({
      targetPolicy: "none",
      recordValue: `v=DMARC1; p=none; rua=mailto:${"a".repeat(48)}@reports.example.invalid`,
    });
    expect(result.recommendation).toBe("advance");
    expect(result.nextAction?.blocked).toBe(false);
    expect(result.readiness.suitableForEnforcement).toBe(false);
    snapshots.latest = () =>
      Promise.resolve({
        ...originalSnapshot,
        records: originalSnapshot.records.map((record) => ({
          ...record,
          state: "unresolved" as const,
          value: null,
        })),
      });
    expect((await repository.load("tenant-a"))[0]?.nextStep).toBeNull();
  });
  it("loads source entities once and intersects them with each domain inventory", async () => {
    const loadSourceEntities = vi.fn(() =>
      Promise.resolve([sourceEntity("catalogue:fictional-mail", ["192.0.2.1", "192.0.2.99"])]),
    );
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: () =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [
            {
              sourceIp: "192.0.2.1",
              classification: "unknown",
              authentication: "fail",
              messageCount: 10,
              periodsObserved: 2,
            },
          ],
        }),
      loadReportObservations: () => Promise.resolve([]),
      loadSourceEntities,
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });

    const assessments = await repository.load("tenant-a");

    expect(loadSourceEntities).toHaveBeenCalledOnce();
    expect(assessments[0]?.readiness.blockingSourceCount).toBe(1);
    expect(assessments[0]?.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "source-entity-decision",
          sourceEntityKey: "catalogue:fictional-mail",
          messageCount: 10,
        }),
      ]),
    );
  });

  it("projects a monitored domain from persisted DNS and complete sender evidence", async () => {
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: vi.fn<RolloutRepositoryDependencies["loadInventory"]>(() =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [
            {
              sourceIp: "192.0.2.1",
              classification: "authorised-sender",
              authentication: "pass",
              messageCount: 10,
              periodsObserved: 2,
            },
          ],
        }),
      ),
      loadReportObservations: vi.fn<RolloutRepositoryDependencies["loadReportObservations"]>(() =>
        Promise.resolve([
          {
            sourceIp: "192.0.2.1",
            messageCount: 10,
            dkimEvaluated: "pass",
            spfEvaluated: "fail",
            periodStart: 1_785_561_600,
            periodEnd: 1_785_648_000,
          },
        ]),
      ),
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });

    await expect(repository.load("tenant-a")).resolves.toMatchObject([
      {
        policyDomain: "example.invalid",
        currentStage: { kind: "monitoring", policy: "none" },
        observationWindow: { observedDays: 40, adequate: true },
        recommendation: "advance",
        blockers: [],
        impacts: [
          { targetPolicy: "quarantine", affectedMessages: 0 },
          { targetPolicy: "reject", affectedMessages: 0 },
        ],
      },
    ]);
  });

  it("loads report observations in one grouped operation for all domains", async () => {
    const loadReportObservations = vi.fn(() => Promise.resolve([]));
    const loadReportObservationsForDomains = vi.fn(() =>
      Promise.resolve(
        new Map([
          [
            "example.invalid",
            [
              {
                sourceIp: "192.0.2.1",
                messageCount: 10,
                dkimEvaluated: "pass",
                spfEvaluated: "fail",
                periodStart: 1_785_561_600,
                periodEnd: 1_785_648_000,
              },
            ],
          ],
        ]),
      ),
    );
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: () =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [],
        }),
      loadReportObservations,
      loadReportObservationsForDomains,
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });

    await repository.load("tenant-a");

    expect(loadReportObservationsForDomains).toHaveBeenCalledWith("tenant-a", ["example.invalid"]);
    expect(loadReportObservations).not.toHaveBeenCalled();
  });

  it("keeps retention-expired evidence distinct from no received reports", async () => {
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: () =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [],
        }),
      loadReportObservations: () => Promise.resolve([]),
      loadReportEvidenceAvailabilityForDomains: () =>
        Promise.resolve(new Map([["example.invalid", "retention-expired" as const]])),
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });

    await expect(repository.load("tenant-a")).resolves.toMatchObject([
      {
        observationWindow: { evidenceAvailability: "retention-expired" },
        impacts: [
          { evidenceAvailability: "retention-expired", affectedMessages: null },
          { evidenceAvailability: "retention-expired", affectedMessages: null },
        ],
      },
    ]);
  });

  it("passes durable remediation evidence into the rollout projection", async () => {
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: vi.fn<RolloutRepositoryDependencies["loadInventory"]>(() =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [
            {
              sourceIp: "192.0.2.1",
              classification: "unknown",
              authentication: "fail",
              messageCount: 10,
              periodsObserved: 2,
            },
          ],
        }),
      ),
      loadReportObservations: vi.fn<RolloutRepositoryDependencies["loadReportObservations"]>(() =>
        Promise.resolve([
          {
            sourceIp: "192.0.2.1",
            messageCount: 10,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: 1_785_561_600,
            periodEnd: 1_785_648_000,
          },
        ]),
      ),
      loadRemediationEvidence: vi.fn<
        NonNullable<RolloutRepositoryDependencies["loadRemediationEvidence"]>
      >(() =>
        Promise.resolve([
          {
            sourceIp: "192.0.2.1",
            decision: "unauthorized",
            platform: null,
            dkimRecords: [],
          },
        ]),
      ),
      now: () => new Date("2026-08-20T00:00:00.000Z"),
    });

    await expect(repository.load("tenant-a")).resolves.toMatchObject([
      {
        blockers: [],
        senderRemediations: [
          {
            sourceIp: "192.0.2.1",
            decision: "unauthorized",
            progress: "dismissed-illegitimate",
          },
        ],
      },
    ]);
  });

  it("rejects an invalid injected current time at the repository boundary", async () => {
    const repository = createRolloutRepository({
      domains: domainsStore(),
      snapshots: snapshotStore(),
      loadInventory: () =>
        Promise.resolve({
          domain: "example.invalid",
          observedSince: "2026-07-01T00:00:00.000Z",
          observedUntil: "2026-08-10T00:00:00.000Z",
          sources: [],
        }),
      loadReportObservations: () => Promise.resolve([]),
      now: () => new Date(Number.NaN),
    });

    await expect(repository.load("tenant-a")).rejects.toThrow("rollout current time is invalid");
  });

  it("maps exact platform keys, durable decisions, and unambiguous stored DKIM records", () => {
    expect(
      buildRolloutRemediationEvidence(
        [
          {
            tenantId: "tenant-a",
            sourceIp: "192.0.2.1",
            providerKey: "fictional-mail",
            decision: "authorized",
            dkimDomain: "example.invalid",
            dkimSelector: "selector1",
          },
          {
            tenantId: "tenant-a",
            sourceIp: "192.0.2.2",
            providerKey: "provider-label-only",
            decision: null,
            dkimDomain: null,
            dkimSelector: null,
          },
        ],
        {
          id: "snapshot-fictional",
          tenantId: "tenant-a",
          domain: "example.invalid",
          observedAt: "2026-08-20T00:00:00.000Z",
          trigger: "scheduled",
          records: [
            {
              recordKind: "dkim",
              lookupName: "selector1._domainkey.example.invalid",
              recordType: "TXT",
              selectorKey: "selector1",
              answerIndex: 0,
              state: "present",
              value: "v=DKIM1; k=rsa; p=FictionalPublicKey",
              preference: null,
              errorCode: null,
            },
          ],
        },
        {
          format: "platform-spf-v1",
          refreshedAt: "2026-08-19T00:00:00.000Z",
          entries: [
            {
              key: "fictional-mail",
              name: "Fictional Mail",
              category: "originating-platform",
              spfInclude: "_spf.example.invalid",
              guidanceUrl: "https://docs.example.invalid/authentication-guidance",
              verifiedAtRuntime: true,
              expansion: {
                platformKey: "fictional-mail",
                prefixes: [],
                refreshedAt: "2026-08-19T00:00:00.000Z",
                dynamic: false,
                truncated: [],
                macroOracleRequired: false,
                intentionalNoRanges: true,
              },
            },
          ],
        },
      ),
    ).toEqual([
      {
        sourceIp: "192.0.2.1",
        decision: "authorized",
        platform: {
          platformKey: "fictional-mail",
          platformName: "Fictional Mail",
          guidanceUrl: "https://docs.example.invalid/authentication-guidance",
          spfInclude: "_spf.example.invalid",
          snapshotRefreshedAt: "2026-08-19T00:00:00.000Z",
          verifiedAtRuntime: true,
        },
        reportInclusionOrigins: ["unassessed"],
        dkimRecords: [
          {
            recordName: "selector1._domainkey.example.invalid",
            recordValue: "v=DKIM1; k=rsa; p=FictionalPublicKey",
            observedAt: "2026-08-20T00:00:00.000Z",
          },
        ],
      },
      {
        sourceIp: "192.0.2.2",
        decision: "uncategorized",
        platform: null,
        reportInclusionOrigins: ["unassessed"],
        dkimRecords: [],
      },
    ]);
  });

  it("withholds stored DKIM evidence when one selector name has multiple records", () => {
    expect(
      buildRolloutRemediationEvidence(
        [
          {
            tenantId: "tenant-a",
            sourceIp: "192.0.2.1",
            providerKey: null,
            decision: "forwarder",
            dkimDomain: "example.invalid",
            dkimSelector: "selector1",
          },
        ],
        {
          id: "snapshot-fictional",
          tenantId: "tenant-a",
          domain: "example.invalid",
          observedAt: "2026-08-20T00:00:00.000Z",
          trigger: "scheduled",
          records: [
            {
              recordKind: "dkim",
              lookupName: "selector1._domainkey.example.invalid",
              recordType: "TXT",
              selectorKey: "selector1",
              answerIndex: 0,
              state: "present",
              value: "v=DKIM1; p=FirstFictionalKey",
              preference: null,
              errorCode: null,
            },
            {
              recordKind: "dkim",
              lookupName: "selector1._domainkey.example.invalid",
              recordType: "TXT",
              selectorKey: "selector1",
              answerIndex: 1,
              state: "present",
              value: "v=DKIM1; p=SecondFictionalKey",
              preference: null,
              errorCode: null,
            },
          ],
        },
        null,
      ),
    ).toEqual([
      {
        sourceIp: "192.0.2.1",
        decision: "forwarder",
        platform: null,
        reportInclusionOrigins: ["unassessed"],
        dkimRecords: [],
      },
    ]);
  });

  it("withholds only the source whose durable evidence is inconsistent", () => {
    expect(
      buildRolloutRemediationEvidence(
        [
          {
            tenantId: "tenant-a",
            sourceIp: "192.0.2.1",
            providerKey: "fictional-mail",
            decision: "authorized",
            dkimDomain: null,
            dkimSelector: null,
          },
          {
            tenantId: "tenant-a",
            sourceIp: "192.0.2.1",
            providerKey: "different-platform",
            decision: "authorized",
            dkimDomain: null,
            dkimSelector: null,
          },
          {
            tenantId: "tenant-a",
            sourceIp: "192.0.2.2",
            providerKey: null,
            decision: "forwarder",
            dkimDomain: null,
            dkimSelector: null,
          },
        ],
        null,
        null,
      ),
    ).toEqual([
      {
        sourceIp: "192.0.2.2",
        decision: "forwarder",
        platform: null,
        reportInclusionOrigins: ["unassessed"],
        dkimRecords: [],
      },
    ]);
  });
});

function sourceEntity(key: string, addresses: readonly string[]) {
  return {
    key,
    name: "Fictional Mail",
    attribution: "catalogue" as const,
    weak: false,
    decision: "uncategorized" as const,
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 11,
    compliancePercent: 0,
    addresses: addresses.map((ip, index) => ({
      ip,
      ptr: null,
      asn: null,
      networkOperator: null,
      firstSeen: "2026-07-01T00:00:00.000Z",
      lastSeen: "2026-08-10T00:00:00.000Z",
      messageCount: index === 0 ? 10 : 1,
      passingMessages: 0,
    })),
    showAddressesByDefault: true,
  };
}

function domainsStore(): MonitoredDomainStore {
  return {
    list: vi.fn<MonitoredDomainStore["list"]>(() =>
      Promise.resolve([
        {
          tenant_id: "tenant-a",
          domain: "example.invalid",
          added_at: "2026-07-01T00:00:00.000Z",
          ingest_mode: "central",
          report_token: "fictional-token",
          is_active: 1,
        },
      ]),
    ),
    find: vi.fn(() => Promise.resolve(null)),
    insert: vi.fn(() => Promise.resolve()),
    update: vi.fn(() => Promise.resolve(false)),
    remove: vi.fn(() => Promise.resolve(false)),
    retainedCounts: vi.fn(() => Promise.resolve({ reports: 0, assessmentRuns: 0 })),
  };
}

function snapshotStore(): DomainDnsSnapshotStore {
  return {
    persist: vi.fn(() => Promise.resolve()),
    latest: vi.fn<DomainDnsSnapshotStore["latest"]>(() =>
      Promise.resolve({
        id: "snapshot-fictional",
        tenantId: "tenant-a",
        domain: "example.invalid",
        observedAt: "2026-08-20T00:00:00.000Z",
        trigger: "scheduled",
        records: [
          {
            recordKind: "dmarc",
            lookupName: "_dmarc.example.invalid",
            recordType: "TXT",
            selectorKey: "",
            answerIndex: 0,
            state: "present",
            value: "v=DMARC1; p=none",
            preference: null,
            errorCode: null,
          },
        ],
      }),
    ),
  };
}
