import { describe, expect, it } from "vitest";

import { buildRolloutAssessment, type RolloutProjectionInput } from "../../../src/features/rollout";

const observedSince = "2026-07-01T00:00:00.000Z";
const observedUntil = "2026-08-01T00:00:00.000Z";
const now = "2026-08-05T00:00:00.000Z";

const establishedSource = {
  sourceIp: "192.0.2.10",
  classification: "authorised-sender" as const,
  authentication: "pass" as const,
  messageCount: 100,
  periodsObserved: 12,
};

function input(overrides: Partial<RolloutProjectionInput> = {}): RolloutProjectionInput {
  return {
    policyDomain: "example.invalid",
    inventory: {
      domain: "example.invalid",
      observedSince,
      observedUntil,
      sources: [establishedSource],
    },
    reportObservations: [
      {
        sourceIp: "192.0.2.10",
        sender: "sender.example.invalid",
        messageCount: 80,
        dkimEvaluated: "pass",
        spfEvaluated: "fail",
        periodStart: observedSince,
        periodEnd: observedUntil,
      },
      {
        sourceIp: "192.0.2.10",
        sender: "sender.example.invalid",
        messageCount: 20,
        dkimEvaluated: "fail",
        spfEvaluated: "fail",
        periodStart: observedSince,
        periodEnd: observedUntil,
      },
    ],
    currentPolicy: {
      record: "v=DMARC1; p=none; rua=mailto:reports@example.invalid",
      observedAt: "2026-07-30T00:00:00.000Z",
    },
    now,
    ...overrides,
  };
}

describe("truthful rollout guidance", () => {
  it.each(["quarantine", "reject"] as const)(
    "models only steps stricter than active %s",
    (policy) => {
      const result = buildRolloutAssessment(
        input({
          currentPolicy: { record: `v=DMARC1; p=${policy}`, observedAt: now },
        }),
      );
      expect(result.impacts.map(({ targetPolicy }) => targetPolicy)).toEqual(
        policy === "reject" ? [] : ["reject"],
      );
    },
  );

  it("separates wholly failing undecided spoofing from approved sender remediation", () => {
    const spoof = {
      ...establishedSource,
      sourceIp: "192.0.2.11",
      classification: "unknown" as const,
      authentication: "fail" as const,
    };
    const result = buildRolloutAssessment(
      input({
        currentPolicy: { record: "v=DMARC1; p=reject", observedAt: now },
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [spoof],
        },
        reportObservations: [
          {
            sourceIp: spoof.sourceIp,
            messageCount: 100,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            disposition: "reject",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
        remediationEvidence: [
          {
            sourceIp: spoof.sourceIp,
            decision: "uncategorized",
            platform: null,
            dkimRecords: [],
          },
        ],
        sourceEntities: [
          sourceEntity({
            key: "unresolved:spoof",
            name: "Unknown source",
            addresses: [spoof.sourceIp],
          }),
        ],
      }),
    );
    expect(result.blockers).toEqual([]);
    expect(result.senderRemediations).toEqual([]);
    expect(result.blockedSpoofing).toEqual([
      expect.objectContaining({
        sourceIp: spoof.sourceIp,
        messageCount: 100,
        blockedMessages: 100,
      }),
    ]);
    expect(result.readiness.blockingSourceCount).toBe(0);

    const approved = buildRolloutAssessment(
      input({
        currentPolicy: { record: "v=DMARC1; p=reject", observedAt: now },
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [spoof],
        },
        reportObservations: [
          {
            sourceIp: spoof.sourceIp,
            messageCount: 100,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
        remediationEvidence: [
          {
            sourceIp: spoof.sourceIp,
            decision: "authorized",
            platform: null,
            dkimRecords: [],
          },
        ],
      }),
    );
    expect(approved.blockers.some(({ kind }) => kind === "unauthenticated-sender")).toBe(true);
    expect(approved.blockedSpoofing).toEqual([]);
  });

  it("retains decision blockers before a quarantine-to-reject advance", () => {
    const result = buildRolloutAssessment(
      input({
        currentPolicy: { record: "v=DMARC1; p=quarantine", observedAt: now },
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [{ ...establishedSource, classification: "unknown", authentication: "fail" }],
        },
        reportObservations: [
          {
            sourceIp: establishedSource.sourceIp,
            messageCount: 100,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            disposition: "quarantine",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
      }),
    );
    expect(result.blockedSpoofing).toEqual([]);
    expect(result.blockers.some(({ kind }) => kind === "unidentified-sender")).toBe(true);
    expect(result.nextAction?.blocked).toBe(true);
    expect(result.recommendation).toBe("hold");
  });

  it("keeps passing undecided entity review neutral and omits duplicate address remediation", () => {
    const entity = {
      ...sourceEntity({
        key: "catalogue:fictional",
        name: "Fictional Mail",
        addresses: ["192.0.2.10", "192.0.2.11"],
      }),
      compliancePercent: 100,
    };
    const result = buildRolloutAssessment(
      input({
        sourceEntities: [entity],
        remediationEvidence: [
          {
            sourceIp: "192.0.2.10",
            decision: "uncategorized",
            platform: null,
            dkimRecords: [],
          },
        ],
      }),
    );
    expect(result.blockers.filter(({ kind }) => kind === "source-entity-decision")).toEqual([
      expect.objectContaining({
        severity: "warn",
        sourceEntityKey: entity.key,
      }),
    ]);
    expect(result.senderRemediations).toEqual([]);
  });
});

describe("rollout readiness and policy impact", () => {
  it("counts unresolved named source entities once and links each blocker to remediation", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "unknown",
              authentication: "fail",
              messageCount: 30,
              periodsObserved: 2,
            },
            {
              sourceIp: "192.0.2.12",
              classification: "unknown",
              authentication: "fail",
              messageCount: 20,
              periodsObserved: 2,
            },
          ],
        },
        sourceEntities: [
          sourceEntity({
            key: "catalogue:fictional-mail",
            name: "Fictional Mail",
            addresses: ["192.0.2.11", "192.0.2.12"],
          }),
        ],
      }),
    );

    expect(result.readiness).toMatchObject({
      state: "not-ready",
      blockingSourceCount: 1,
    });
    expect(result.blockers.filter(({ kind }) => kind === "source-entity-decision")).toEqual([
      expect.objectContaining({
        sourceEntityKey: "catalogue:fictional-mail",
        sourceEntityName: "Fictional Mail",
        messageCount: 50,
        remediationHref: "/sources",
      }),
    ]);
    expect(result.blockers.some(({ sourceIp }) => sourceIp === "192.0.2.11")).toBe(false);
    expect(result.blockers.some(({ sourceIp }) => sourceIp === "192.0.2.12")).toBe(false);
  });

  it("uses the named-entity decision instead of retaining an address-level review blocker", () => {
    const entity = sourceEntity({
      key: "catalogue:fictional-mail",
      name: "Fictional Mail",
      addresses: ["192.0.2.10"],
    });
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [{ ...establishedSource, classification: "unknown" }],
        },
        sourceEntities: [{ ...entity, decision: "authorized", compliancePercent: 100 }],
      }),
    );

    expect(result.readiness).toMatchObject({
      state: "ready",
      blockingSourceCount: 0,
    });
    expect(result.blockers).toEqual([]);
  });

  it("uses an honest cannot-evaluate state when required evidence is missing", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [],
        },
        reportObservations: [],
        sourceEntities: [],
      }),
    );

    expect(result.readiness.state).toBe("cannot-evaluate");
    expect(result.readiness.basis).toContain("cannot be evaluated");
    expect(result.readiness).not.toHaveProperty("score");
    expect(
      result.blockers.every(
        ({ remediationHref }) => remediationHref !== undefined && remediationHref.startsWith("/"),
      ),
    ).toBe(true);
  });

  it("frames a domain already at reject as maintain and verify even with blockers", () => {
    const result = buildRolloutAssessment(
      input({
        currentPolicy: {
          record: "v=DMARC1; p=reject; rua=mailto:reports@example.invalid",
          observedAt: "2026-07-30T00:00:00.000Z",
        },
        sourceEntities: [
          sourceEntity({
            key: "domain:sender.example.invalid",
            name: "sender.example.invalid",
            addresses: ["192.0.2.10"],
          }),
        ],
      }),
    );

    expect(result.readiness.state).toBe("maintain-and-verify");
    expect(result.recommendationDetail).toContain("Maintain and verify");
    expect(result.recommendationDetail).not.toContain("Hold at");
  });

  it("allows an advance only with an adequate complete inventory and models each stricter step", () => {
    const result = buildRolloutAssessment(input());

    expect(result.observationWindow).toMatchObject({
      observedDays: 31,
      minimumDays: 30,
      adequate: true,
    });
    expect(result.currentStage).toMatchObject({
      kind: "monitoring",
      daysInStage: 6,
      isStalled: false,
    });
    expect(result.recommendation).toBe("advance");
    expect(result.readiness.hasObservedSources).toBe(true);
    expect(result.nextStep?.targetPolicy).toBe("quarantine");
    expect(result.blockers).toEqual([]);

    expect(result.impacts).toEqual([
      expect.objectContaining({
        targetPolicy: "quarantine",
        evidenceState: "available",
        observedMessages: 100,
        evaluatedMessages: 100,
        failedMessages: 20,
        unknownMessages: 0,
        affectedMessages: 20,
        affectedSenders: [
          expect.objectContaining({
            sourceIp: "192.0.2.10",
            sender: "sender.example.invalid",
            messageCount: 20,
          }),
        ],
      }),
      expect.objectContaining({
        targetPolicy: "reject",
        affectedMessages: 20,
      }),
    ]);
  });

  it("holds for an inadequate window and does not invent impact from an empty inventory", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince: "2026-07-20T00:00:00.000Z",
          observedUntil: "2026-08-01T00:00:00.000Z",
          sources: [establishedSource],
        },
        reportObservations: [],
      }),
    );

    expect(result.observationWindow).toMatchObject({
      observedDays: 12,
      adequate: false,
    });
    expect(result.recommendation).toBe("hold");
    expect(result.blockers.map(({ kind }) => kind)).toEqual([
      "observation-window",
      "report-evidence-unavailable",
    ]);
    expect(result.impacts[0]).toMatchObject({
      evidenceState: "unavailable",
      affectedMessages: null,
    });

    const empty = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [],
        },
        reportObservations: [],
      }),
    );
    expect(empty.recommendation).toBe("hold");
    expect(empty.readiness.hasObservedSources).toBe(false);
    expect(empty.observationWindow.evidenceAvailability).toBe("never-received");
    expect(empty.blockers.map(({ kind }) => kind)).toEqual([
      "empty-inventory",
      "report-evidence-unavailable",
    ]);
    expect(empty.impacts[1]?.affectedMessages).toBeNull();
    expect(empty.impacts[1]?.evidenceAvailability).toBe("never-received");
  });

  it("names incomplete senders and gives concrete remediation instead of relying on pass rate", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "unknown",
              authentication: "fail",
              messageCount: 3,
              periodsObserved: 1,
            },
          ],
        },
      }),
    );

    expect(result.recommendation).toBe("hold");
    const unidentified = result.blockers.find(({ kind }) => kind === "unidentified-sender");
    const unauthenticated = result.blockers.find(({ kind }) => kind === "unauthenticated-sender");
    const lowFrequency = result.blockers.find(({ kind }) => kind === "low-frequency-sender");
    expect(unidentified?.sourceIp).toBe("192.0.2.11");
    expect(unidentified?.remediation).toContain("Identify the owner");
    expect(unauthenticated?.sourceIp).toBe("192.0.2.11");
    expect(unauthenticated?.remediation).toContain("Repair DKIM and/or SPF");
    expect(lowFrequency?.sourceIp).toBe("192.0.2.11");
    expect(lowFrequency?.remediation).toContain("Keep observing");
    expect(result.readiness.suitableForEnforcement).toBe(false);
  });

  it("ranks blocking-sender remediation by observed message volume", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "unknown",
              authentication: "fail",
              messageCount: 700,
              periodsObserved: 4,
            },
            {
              sourceIp: "192.0.2.12",
              classification: "unknown",
              authentication: "fail",
              messageCount: 25,
              periodsObserved: 3,
            },
          ],
        },
        reportObservations: [
          ...input().reportObservations,
          {
            sourceIp: "192.0.2.11",
            sender: "high-volume.example.invalid",
            messageCount: 700,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
          {
            sourceIp: "192.0.2.12",
            sender: "low-volume.example.invalid",
            messageCount: 25,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
      }),
    );

    expect(
      result.senderRemediations.map(({ sourceIp, rank, messageCount }) => ({
        sourceIp,
        rank,
        messageCount,
      })),
    ).toEqual([
      { sourceIp: "192.0.2.11", rank: 1, messageCount: 700 },
      { sourceIp: "192.0.2.12", rank: 2, messageCount: 25 },
    ]);
  });

  it("uses verified platform evidence for an exact SPF include and never guesses from a provider label", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "unknown",
              authentication: "fail",
              messageCount: 700,
              periodsObserved: 4,
            },
            {
              sourceIp: "192.0.2.12",
              classification: "unknown",
              authentication: "fail",
              messageCount: 25,
              periodsObserved: 3,
            },
          ],
        },
        reportObservations: [
          ...input().reportObservations,
          {
            sourceIp: "192.0.2.11",
            providerName: "fictional-mail",
            messageCount: 700,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
          {
            sourceIp: "192.0.2.12",
            providerName: "label-is-not-evidence",
            messageCount: 25,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
        remediationEvidence: [
          {
            sourceIp: "192.0.2.11",
            decision: "authorized",
            platform: {
              platformKey: "fictional-mail",
              platformName: "Fictional Mail",
              guidanceUrl: "https://docs.example.invalid/authentication",
              spfInclude: "_spf.example.invalid",
              snapshotRefreshedAt: "2026-08-20T00:00:00.000Z",
              verifiedAtRuntime: true,
            },
            dkimRecords: [],
          },
        ],
      }),
    );

    expect(result.senderRemediations[0]).toMatchObject({
      sourceIp: "192.0.2.11",
      decision: "authorized",
      progress: "in-progress",
      availability: "exact",
      platform: {
        platformName: "Fictional Mail",
        guidanceUrl: "https://docs.example.invalid/authentication",
      },
      exactRecords: [
        {
          kind: "spf-include",
          recordName: "@",
          recordType: "TXT",
          value: "include:_spf.example.invalid",
          provenance: "versioned-platform-spf",
        },
      ],
    });
    expect(result.senderRemediations[1]).toMatchObject({
      sourceIp: "192.0.2.12",
      decision: "uncategorized",
      progress: "needs-review",
      availability: "unavailable",
      platform: null,
      exactRecords: [],
    });
  });

  it("rejects platform remediation evidence that was not runtime verified", () => {
    const remediationEvidence: NonNullable<RolloutProjectionInput["remediationEvidence"]> = [
      {
        sourceIp: "192.0.2.11",
        decision: "authorized",
        platform: {
          platformKey: "fictional-mail",
          platformName: "Fictional Mail",
          guidanceUrl: "https://docs.example.invalid/authentication",
          spfInclude: "_spf.example.invalid",
          snapshotRefreshedAt: "2026-08-20T00:00:00.000Z",
          verifiedAtRuntime: false,
        },
        dkimRecords: [],
      },
    ];

    expect(() => buildRolloutAssessment(input({ remediationEvidence }))).toThrow(
      "Rollout platform evidence is invalid.",
    );
  });

  it("withholds an ambiguous DKIM record instead of choosing a value", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "misconfigured",
              authentication: "fail",
              messageCount: 70,
              periodsObserved: 4,
            },
          ],
        },
        reportObservations: [
          ...input().reportObservations,
          {
            sourceIp: "192.0.2.11",
            sender: "sender.example.invalid",
            messageCount: 70,
            dkimEvaluated: "fail",
            spfEvaluated: "pass",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
        remediationEvidence: [
          {
            sourceIp: "192.0.2.11",
            decision: "authorized",
            platform: null,
            dkimRecords: [
              {
                recordName: "selector1._domainkey.example.invalid",
                recordValue: "v=DKIM1; k=rsa; p=FictionalPublicKey",
                observedAt: "2026-08-19T00:00:00.000Z",
              },
              {
                recordName: "selector1._domainkey.example.invalid",
                recordValue: "v=DKIM1; k=rsa; p=DifferentFictionalKey",
                observedAt: "2026-08-19T00:00:00.000Z",
              },
            ],
          },
        ],
      }),
    );

    expect(result.senderRemediations[0]).toMatchObject({
      availability: "unavailable",
      exactRecords: [],
    });
  });

  it("returns an exact DKIM record from one stored selector value", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "misconfigured",
              authentication: "fail",
              messageCount: 70,
              periodsObserved: 4,
            },
          ],
        },
        reportObservations: [
          ...input().reportObservations,
          {
            sourceIp: "192.0.2.11",
            sender: "sender.example.invalid",
            messageCount: 70,
            dkimEvaluated: "fail",
            spfEvaluated: "pass",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
        remediationEvidence: [
          {
            sourceIp: "192.0.2.11",
            decision: "authorized",
            platform: null,
            dkimRecords: [
              {
                recordName: "selector1._domainkey.example.invalid",
                recordValue: "v=DKIM1; k=rsa; p=FictionalPublicKey",
                observedAt: "2026-08-19T00:00:00.000Z",
              },
            ],
          },
        ],
      }),
    );

    expect(result.senderRemediations[0]?.exactRecords).toEqual([
      expect.objectContaining({
        kind: "dkim-record",
        recordName: "selector1._domainkey.example.invalid",
        value: "v=DKIM1; k=rsa; p=FictionalPublicKey",
        provenance: "stored-dkim-snapshot",
      }),
    ]);
  });

  it("keeps named platform guidance distinct from an unavailable exact record", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "misconfigured",
              authentication: "fail",
              messageCount: 70,
              periodsObserved: 4,
            },
          ],
        },
        remediationEvidence: [
          {
            sourceIp: "192.0.2.11",
            decision: "authorized",
            platform: {
              platformKey: "fictional-mail",
              platformName: "Fictional Mail",
              guidanceUrl: "https://docs.example.invalid/authentication",
              spfInclude: null,
              snapshotRefreshedAt: "2026-08-20T00:00:00.000Z",
              verifiedAtRuntime: true,
            },
            dkimRecords: [],
          },
        ],
      }),
    );

    expect(result.senderRemediations[0]).toMatchObject({
      availability: "guidance-only",
      platform: {
        platformName: "Fictional Mail",
        guidanceUrl: "https://docs.example.invalid/authentication",
      },
      exactRecords: [],
    });
  });

  it("uses the existing unauthorized decision to dismiss an illegitimate sender blocker", () => {
    const result = buildRolloutAssessment(
      input({
        inventory: {
          domain: "example.invalid",
          observedSince,
          observedUntil,
          sources: [
            establishedSource,
            {
              sourceIp: "192.0.2.11",
              classification: "unknown",
              authentication: "fail",
              messageCount: 70,
              periodsObserved: 4,
            },
          ],
        },
        reportObservations: [
          ...input().reportObservations,
          {
            sourceIp: "192.0.2.11",
            sender: "unwanted.example.invalid",
            messageCount: 70,
            dkimEvaluated: "fail",
            spfEvaluated: "fail",
            periodStart: observedSince,
            periodEnd: observedUntil,
          },
        ],
        remediationEvidence: [
          {
            sourceIp: "192.0.2.11",
            decision: "unauthorized",
            platform: null,
            dkimRecords: [],
          },
        ],
      }),
    );

    expect(result.blockers.some(({ sourceIp }) => sourceIp === "192.0.2.11")).toBe(false);
    expect(result.senderRemediations).toEqual([
      expect.objectContaining({
        rank: null,
        sourceIp: "192.0.2.11",
        blocking: false,
        decision: "unauthorized",
        progress: "dismissed-illegitimate",
      }),
    ]);
    expect(result.recommendation).toBe("advance");
  });
});

function sourceEntity(input: {
  readonly key: string;
  readonly name: string;
  readonly addresses: readonly string[];
}) {
  return {
    key: input.key,
    name: input.name,
    attribution: "catalogue" as const,
    weak: false,
    decision: "uncategorized" as const,
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 50,
    compliancePercent: 0,
    addresses: input.addresses.map((ip) => ({
      ip,
      ptr: null,
      asn: null,
      networkOperator: null,
      firstSeen: observedSince,
      lastSeen: observedUntil,
      messageCount: ip === "192.0.2.11" ? 30 : 20,
      passingMessages: 0,
    })),
    showAddressesByDefault: true,
  };
}

describe("rollout policy stages", () => {
  it("supports legacy pct as a compatibility stage and recommends binary t=n", () => {
    const result = buildRolloutAssessment(
      input({
        currentPolicy: {
          record: "v=DMARC1; p=quarantine; pct=25; rua=mailto:reports@example.invalid",
          observedAt: "2026-07-30T00:00:00.000Z",
        },
      }),
    );

    expect(result.currentStage).toMatchObject({
      kind: "legacy-sampling",
      mechanism: "legacy-pct",
      pct: 25,
      policy: "quarantine",
    });
    expect(result.nextStep).toMatchObject({
      kind: "replace-legacy-sampling",
      targetPolicy: "quarantine",
      targetTesting: "n",
    });
    expect(result.nextStep?.recordValue).toContain("p=quarantine");
    expect(result.nextStep?.recordValue).toContain("t=n");
    expect(result.nextStep?.recordValue).not.toContain("pct=");
    expect(result.nextStep?.reason).toContain("removed");
  });

  it("strips obsolete legacy pct, rf, and ri tags when emitting RFC 9989 target records", () => {
    const result = buildRolloutAssessment(
      input({
        currentPolicy: {
          record:
            "v=DMARC1; p=quarantine; pct=25; rf=afrf; ri=3600; rua=mailto:reports@example.invalid",
          observedAt: "2026-07-30T00:00:00.000Z",
        },
      }),
    );

    expect(result.nextStep?.recordValue).not.toContain("rf=");
    expect(result.nextStep?.recordValue).not.toContain("ri=");
    expect(result.nextStep?.recordValue).not.toContain("pct=");
    expect(result.nextStep?.recordValue).toContain("t=n");
  });

  it("floors fractional seconds from numeric milliseconds and timestamp strings", () => {
    expect(() =>
      buildRolloutAssessment(
        input({
          reportObservations: [
            {
              sourceIp: "192.0.2.10",
              messageCount: 10,
              dkimEvaluated: "pass",
              spfEvaluated: "pass",
              periodStart: 1_785_561_600_123,
              periodEnd: 1_785_648_000_987,
            },
            {
              sourceIp: "192.0.2.11",
              messageCount: 5,
              dkimEvaluated: "pass",
              spfEvaluated: "pass",
              periodStart: "2026-08-01T00:00:00.123Z",
              periodEnd: "2026-08-02T00:00:00.987Z",
            },
          ],
        }),
      ),
    ).not.toThrow();
  });

  it("models current t=y as binary testing and recommends exiting testing", () => {
    const result = buildRolloutAssessment(
      input({
        currentPolicy: {
          record: "v=DMARC1; p=reject; t=y; rua=mailto:reports@example.invalid",
          observedAt: "2026-07-30T00:00:00.000Z",
        },
      }),
    );

    expect(result.currentStage).toMatchObject({
      kind: "testing",
      mechanism: "current-t",
      testing: "y",
      policy: "reject",
      effectivePolicy: "quarantine",
    });
    expect(result.nextStep).toMatchObject({
      kind: "exit-testing",
      targetPolicy: "reject",
      targetTesting: "n",
    });
    expect(result.nextStep?.recordValue).toContain("t=n");
  });

  it("surfaces a stage that has stalled instead of silently recommending advance", () => {
    const result = buildRolloutAssessment(
      input({
        currentPolicy: {
          record: "v=DMARC1; p=none; rua=mailto:reports@example.invalid",
          observedAt: "2026-07-01T00:00:00.000Z",
        },
        now: "2026-08-05T00:00:00.000Z",
        stalledAfterDays: 30,
      }),
    );

    expect(result.currentStage).toMatchObject({
      kind: "monitoring",
      daysInStage: 35,
      isStalled: true,
    });
    expect(result.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "stalled-stage" })]),
    );
    expect(result.recommendation).toBe("hold");
  });
});

describe("rollout next action", () => {
  it("describes delegated policy application without performing a mutation", () => {
    const result = buildRolloutAssessment(input({ delegation: { configured: true } }));

    expect(result.nextAction).toMatchObject({
      kind: "apply-delegated-policy",
      mode: "delegated",
      recordName: "_dmarc.example.invalid",
      recordType: "TXT",
      recordValue: "v=DMARC1; p=quarantine; rua=mailto:reports@example.invalid; t=n",
      blocked: false,
    });
  });

  it("gives the exact TXT record for a non-delegated domain", () => {
    const result = buildRolloutAssessment(input({ delegation: { configured: false } }));

    expect(result.nextAction).toMatchObject({
      kind: "publish-dns-record",
      mode: "dns",
      recordName: "_dmarc.example.invalid",
      recordType: "TXT",
      recordValue: "v=DMARC1; p=quarantine; rua=mailto:reports@example.invalid; t=n",
      blocked: false,
    });
  });

  it("carries the single observed DMARC record and omits absent records", () => {
    const present = buildRolloutAssessment(
      input({
        currentPolicy: {
          record: "v=DMARC1; p=none; rua=mailto:reports@example.invalid; future=keep",
          observedAt: now,
        },
      }),
    );
    expect(present.observedRecord).toBe(
      "v=DMARC1; p=none; rua=mailto:reports@example.invalid; future=keep",
    );

    const absent = buildRolloutAssessment(
      input({
        currentPolicy: {
          record: "",
          observedAt: now,
          absent: true,
        },
      }),
    );
    expect(absent.observedRecord).toBeNull();
  });
});
