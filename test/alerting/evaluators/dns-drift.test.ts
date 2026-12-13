import { describe, expect, it, vi } from "vitest";

import {
  createD1DnsDriftProvider,
  createDnsDriftEvaluator,
  type DnsDriftProvider,
} from "../../../src/alerting/evaluators/dns-drift";
import type {
  DomainDnsSnapshot,
  DomainDnsSnapshotRecord,
  SnapshotRecordKind,
  SnapshotRecordState,
} from "../../../src/domains/snapshot";
import type { AlertRuleEvaluationContext } from "../../../src/alerting/evaluation";

const previousAt = "2026-08-18T00:00:00.000Z";
const currentAt = "2026-08-19T00:00:00.000Z";

describe("DNS drift evaluator", () => {
  it("raises a critical policy-downgrade signal with exact before and after values", async () => {
    const provider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject")],
      [record("dmarc", "present", "v=DMARC1; p=none")],
    );

    const signal = await createDnsDriftEvaluator(provider).evaluate(context());

    expect(signal).toMatchObject({
      eventType: "dns-policy-downgrade",
      severity: "critical",
      value: 1,
    });
    expect(JSON.parse(signal?.detail ?? "")).toMatchObject({
      changes: [
        {
          change: "modification",
          recordKind: "dmarc",
          before: [{ state: "present", value: "v=DMARC1; p=reject" }],
          after: [{ state: "present", value: "v=DMARC1; p=none" }],
        },
      ],
    });
  });

  it("fires critical dns-policy-downgrade when a valid DMARC record becomes malformed", async () => {
    const provider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject; pct=100")],
      [record("dmarc", "present", "v=DMARC1; p=reject; pct=")],
    );

    await expect(createDnsDriftEvaluator(provider).evaluate(context())).resolves.toMatchObject({
      eventType: "dns-policy-downgrade",
      severity: "critical",
    });
  });

  it("fires critical dns-policy-downgrade when a DMARC record is deleted", async () => {
    const provider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject")],
      [record("dmarc", "absent")],
    );

    const signal = await createDnsDriftEvaluator(provider).evaluate(context());
    expect(signal).toMatchObject({
      eventType: "dns-policy-downgrade",
      severity: "critical",
    });
    expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
      trustheaderInitiated: false,
    });
  });

  it("detects RFC 9989 t=y and np= DMARC policy downgrades as critical", async () => {
    const testModeProvider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject; sp=reject; np=reject")],
      [record("dmarc", "present", "v=DMARC1; p=reject; sp=reject; np=reject; t=y")],
    );
    await expect(
      createDnsDriftEvaluator(testModeProvider).evaluate(context()),
    ).resolves.toMatchObject({
      eventType: "dns-policy-downgrade",
      severity: "critical",
    });

    const npDowngradeProvider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject; sp=reject; np=reject")],
      [record("dmarc", "present", "v=DMARC1; p=reject; sp=reject; np=none")],
    );
    await expect(
      createDnsDriftEvaluator(npDowngradeProvider).evaluate(context()),
    ).resolves.toMatchObject({
      eventType: "dns-policy-downgrade",
      severity: "critical",
    });

    const implicitNpDowngradeProvider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject")],
      [record("dmarc", "present", "v=DMARC1; p=reject; np=quarantine")],
    );
    await expect(
      createDnsDriftEvaluator(implicitNpDowngradeProvider).evaluate(context()),
    ).resolves.toMatchObject({
      eventType: "dns-policy-downgrade",
      severity: "critical",
    });
  });

  it("distinguishes a complete record removal from modification", async () => {
    const removed = comparisonProvider(
      [record("mx", "present", "10 mx.example.invalid.", 10)],
      [record("mx", "absent")],
    );
    const modified = comparisonProvider(
      [record("spf", "present", "v=spf1 -all")],
      [record("spf", "present", "v=spf1 include:mail.example.invalid -all")],
    );

    const removal = await createDnsDriftEvaluator(removed).evaluate(context());
    const modification = await createDnsDriftEvaluator(modified).evaluate(context());

    expect(parsedChanges(removal?.detail ?? null)[0]?.change).toBe("removal");
    expect(parsedChanges(modification?.detail ?? null)[0]?.change).toBe("modification");
  });

  it("detects drift across every frozen record family and ignores unchanged answers", async () => {
    const families: readonly SnapshotRecordKind[] = [
      "dmarc",
      "spf",
      "dkim",
      "mx",
      "mta-sts",
      "tls-rpt",
    ];
    for (const family of families) {
      const provider = comparisonProvider(
        [record(family, "present", `${family}-before`)],
        [record(family, "present", `${family}-after`)],
      );
      await expect(createDnsDriftEvaluator(provider).evaluate(context())).resolves.toMatchObject({
        eventType: "dns-record-drift",
        value: 1,
      });
    }

    const provider = comparisonProvider(
      [record("tls-rpt", "present", "v=TLSRPTv1; rua=mailto:tls@example.invalid")],
      [record("tls-rpt", "present", "v=TLSRPTv1; rua=mailto:tls@example.invalid")],
    );
    await expect(createDnsDriftEvaluator(provider).evaluate(context())).resolves.toBeNull();
  });

  it("does not turn an unresolved lookup into an absent record", async () => {
    const provider = comparisonProvider(
      [record("mta-sts", "unresolved")],
      [record("mta-sts", "absent")],
    );

    await expect(createDnsDriftEvaluator(provider).evaluate(context())).resolves.toBeNull();
  });

  it.each([previousAt, currentAt])(
    "suppresses an attributed same-record change at inclusive boundary %s",
    async (at) => {
      const provider = comparisonProvider(
        [record("dmarc", "present", "v=DMARC1; p=reject")],
        [record("dmarc", "present", "v=DMARC1; p=quarantine")],
        [{ recordName: "_dmarc.example.invalid", at }],
      );

      await expect(createDnsDriftEvaluator(provider).evaluate(context())).resolves.toBeNull();
      expect(provider.attributionSpy).toHaveBeenCalledWith({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordName: "_dmarc.example.invalid",
        previousObservedAt: previousAt,
        currentObservedAt: currentAt,
      });
    },
  );

  it("does not suppress an attribution outside the snapshot interval or for another record", async () => {
    const provider = comparisonProvider(
      [record("dmarc", "present", "v=DMARC1; p=reject")],
      [record("dmarc", "present", "v=DMARC1; p=none")],
      [
        {
          recordName: "_dmarc.example.invalid",
          at: "2026-08-17T23:59:59.999Z",
        },
        { recordName: "example.invalid", at: currentAt },
      ],
    );

    await expect(createDnsDriftEvaluator(provider).evaluate(context())).resolves.toMatchObject({
      eventType: "dns-policy-downgrade",
    });
  });

  it("passes the authenticated tenant and domain identities to every provider read", async () => {
    const provider = comparisonProvider(
      [record("spf", "present", "v=spf1 -all")],
      [record("spf", "present", "v=spf1 ~all")],
    );

    await createDnsDriftEvaluator(provider).evaluate(context());

    expect(provider.loadSpy).toHaveBeenCalledWith("tenant-a", "example.invalid");
    expect(provider.attributionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        domain: "example.invalid",
      }),
    );
  });

  it("rejects tenant-wide evaluation instead of issuing an unscoped read", async () => {
    const provider = comparisonProvider([], []);

    await expect(
      createDnsDriftEvaluator(provider).evaluate({
        ...context(),
        policyDomain: null,
      }),
    ).rejects.toThrow("domain-scoped");
    expect(provider.loadSpy).not.toHaveBeenCalled();
  });
});

describe("D1 DNS drift provider", () => {
  it("scopes snapshot and attribution reads to the requested tenant and domain", async () => {
    const calls: {
      readonly sql: string;
      readonly values: readonly unknown[];
    }[] = [];
    const prepare = vi.fn((sql: string) => ({
      bind: (...values: unknown[]) => {
        calls.push({ sql, values });
        return {
          all: () =>
            Promise.resolve({
              results: sql.includes("FROM domain_dns_snapshot_record")
                ? []
                : [
                    {
                      tenant_id: "tenant-a",
                      id: "current",
                      domain: "example.invalid",
                      observed_at: currentAt,
                      trigger: "scheduled",
                    },
                    {
                      tenant_id: "tenant-a",
                      id: "previous",
                      domain: "example.invalid",
                      observed_at: previousAt,
                      trigger: "scheduled",
                    },
                  ],
            }),
          first: () => Promise.resolve({ change_id: "change-1" }),
        };
      },
    }));
    const provider = createD1DnsDriftProvider({ prepare } as never);

    await provider.loadConsecutiveSnapshots("tenant-a", "example.invalid");
    await provider.hasAttributedChange({
      tenantId: "tenant-a",
      domain: "example.invalid",
      recordName: "_dmarc.example.invalid",
      previousObservedAt: previousAt,
      currentObservedAt: currentAt,
    });

    expect(calls).toEqual([
      expect.objectContaining({
        values: ["tenant-a", "example.invalid"],
      }),
      expect.objectContaining({
        values: ["tenant-a", "current", "previous"],
      }),
      expect.objectContaining({
        values: ["tenant-a", "example.invalid", "_dmarc.example.invalid", previousAt, currentAt],
      }),
    ]);
    expect(calls[2]?.sql).toContain("at >= ? AND at <= ?");
  });
});

function context(): AlertRuleEvaluationContext {
  return {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    now: new Date(currentAt),
    rule: {
      ruleId: 3,
      ruleType: "dns-drift-policy-downgrade",
      enabled: true,
      severity: "critical",
      config: {
        configVersion: 1,
        delivery: "immediate",
        scope: "all",
        channelIds: [],
        threshold: 1,
        evaluationIntervalSeconds: 86_400,
        dedupeWindowSeconds: 3_600,
        baselineWindowDays: null,
        comparisonWindowDays: null,
        suppressions: [],
        parameters: {},
      },
    },
    config: {
      configVersion: 1,
      delivery: "immediate",
      scope: "all",
      channelIds: [],
      threshold: 1,
      evaluationIntervalSeconds: 86_400,
      dedupeWindowSeconds: 3_600,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: {},
    },
  };
}

function comparisonProvider(
  previousRecords: readonly DomainDnsSnapshotRecord[],
  currentRecords: readonly DomainDnsSnapshotRecord[],
  attributed: readonly {
    readonly recordName: string;
    readonly at: string;
  }[] = [],
): DnsDriftProvider & {
  loadSpy: ReturnType<typeof vi.fn<DnsDriftProvider["loadConsecutiveSnapshots"]>>;
  attributionSpy: ReturnType<typeof vi.fn<DnsDriftProvider["hasAttributedChange"]>>;
} {
  const loadSpy = vi.fn(() =>
    Promise.resolve({
      previous: snapshot("previous", previousAt, previousRecords),
      current: snapshot("current", currentAt, currentRecords),
    }),
  );
  const attributionSpy = vi.fn((input: Parameters<DnsDriftProvider["hasAttributedChange"]>[0]) =>
    Promise.resolve(
      attributed.some(
        (change) =>
          change.recordName === input.recordName &&
          change.at >= input.previousObservedAt &&
          change.at <= input.currentObservedAt,
      ),
    ),
  );
  return {
    loadConsecutiveSnapshots: loadSpy,
    hasAttributedChange: attributionSpy,
    loadSpy,
    attributionSpy,
  };
}

function parsedChanges(detail: string | null): readonly { change: string }[] {
  return (JSON.parse(detail ?? "") as { changes: { change: string }[] }).changes;
}

function snapshot(
  id: string,
  observedAt: string,
  records: readonly DomainDnsSnapshotRecord[],
): DomainDnsSnapshot {
  return {
    id,
    tenantId: "tenant-a",
    domain: "example.invalid",
    observedAt,
    trigger: "scheduled",
    records,
  };
}

function record(
  recordKind: SnapshotRecordKind,
  state: SnapshotRecordState,
  value: string | null = null,
  preference: number | null = null,
): DomainDnsSnapshotRecord {
  const lookupName =
    recordKind === "dmarc"
      ? "_dmarc.example.invalid"
      : recordKind === "dkim"
        ? "selector._domainkey.example.invalid"
        : recordKind === "mta-sts"
          ? "_mta-sts.example.invalid"
          : recordKind === "tls-rpt"
            ? "_smtp._tls.example.invalid"
            : "example.invalid";
  return {
    recordKind,
    lookupName,
    recordType: recordKind === "mx" ? "MX" : "TXT",
    selectorKey: recordKind === "dkim" ? "selector" : "",
    answerIndex: 0,
    state,
    value,
    preference,
    errorCode: state === "unresolved" ? "dns-error" : null,
  };
}
