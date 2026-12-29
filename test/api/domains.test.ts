import { attachAccessAuthorization } from "../../src/security/roles";
import { describe, expect, it, type Mock, vi } from "vitest";
import type { DomainHandlerDependencies } from "../../src/api/domains";
import { handleDomainsRequest } from "../../src/api/domains";
import type { ApiSuccess } from "../../src/api/http";
import type { DomainCleanupStore } from "../../src/data/domain-cleanup";
import type { DomainDnsSnapshotStore } from "../../src/data/domain-snapshots";
import type { MonitoredDomainStore } from "../../src/data/domains";
import type { ReportAuthorizationDnsResult } from "../../src/dns/report-authorization-service";
import type { DomainDnsSnapshot } from "../../src/domains/snapshot";
import type { DomainHealth } from "../../src/domains/verification";
import { createDelegationExitBundle } from "../../src/onboarding/delegation-exit";
import type { Resolver } from "../../src/shared/resolver";
import type { MonitoredDomainRow } from "../../src/shared/types";

const REPORTING = "reports.example.invalid";
const TOKEN = "b".repeat(48);

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function request(path: string, method = "GET", requestBody?: unknown): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      ...(requestBody === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
  });
}

function row(overrides: Partial<MonitoredDomainRow> = {}): MonitoredDomainRow {
  return {
    tenant_id: "tenant-a",
    domain: "other.invalid",
    added_at: "2026-08-18T00:00:00.000Z",
    report_expectation_started_at: "2026-08-18T00:00:00.000Z",
    ingest_mode: "central",
    report_token: TOKEN,
    is_active: 1,
    intentionally_non_sending: null,
    ...overrides,
  };
}

function store(
  rows: MonitoredDomainRow[] = [],
  onInsert: () => void = () => undefined,
): MonitoredDomainStore & { insert: Mock; update: Mock; list: Mock } {
  return {
    list: vi.fn<MonitoredDomainStore["list"]>(() => Promise.resolve(rows)),
    find: vi.fn<MonitoredDomainStore["find"]>((_tenantId, domain) =>
      Promise.resolve(rows.find((item) => item.domain === domain) ?? null),
    ),
    insert: vi.fn<MonitoredDomainStore["insert"]>(() => {
      onInsert();
      return Promise.resolve();
    }),
    update: vi.fn<MonitoredDomainStore["update"]>(() => Promise.resolve(true)),
    remove: vi.fn<MonitoredDomainStore["remove"]>(() => Promise.resolve(true)),
    retainedCounts: vi.fn<MonitoredDomainStore["retainedCounts"]>(() =>
      Promise.resolve({ reports: 3, assessmentRuns: 2 }),
    ),
    observedMessageCount: vi.fn<NonNullable<MonitoredDomainStore["observedMessageCount"]>>(() =>
      Promise.resolve(0),
    ),
    reportEvidence: vi.fn<NonNullable<MonitoredDomainStore["reportEvidence"]>>(() =>
      Promise.resolve({ observedMessageCount: 0, evidenceAvailability: "available" }),
    ),
  };
}

function txtResolver(answers: Record<string, string[]>): Resolver {
  const query = vi.fn(
    (name: string): Promise<unknown> =>
      Promise.resolve({
        transport: "json" as const,
        message: {
          Status: 0,
          Answer: (answers[name] ?? []).map((data) => ({
            name,
            type: 16,
            TTL: 60,
            data,
          })),
        },
      }),
  );
  return { query } as unknown as Resolver;
}

function snapshots(
  initial: DomainDnsSnapshot | null = null,
): DomainDnsSnapshotStore & { persist: Mock; latest: Mock } {
  let current = initial;
  return {
    persist: vi.fn<DomainDnsSnapshotStore["persist"]>((snapshot) => {
      current = snapshot;
      return Promise.resolve();
    }),
    latest: vi.fn<DomainDnsSnapshotStore["latest"]>(() => Promise.resolve(current)),
  };
}

function cleanupStore(): DomainCleanupStore & {
  removeAndEnqueue: Mock;
  retry: Mock;
} {
  return {
    removeAndEnqueue: vi.fn(() => Promise.resolve(true)),
    due: vi.fn(() => Promise.resolve([])),
    hasCentralReference: vi.fn(() => Promise.resolve(false)),
    complete: vi.fn(() => Promise.resolve()),
    retain: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
  };
}

function verifiedSnapshot(trigger: DomainDnsSnapshot["trigger"] = "scheduled"): DomainDnsSnapshot {
  return {
    id: "snapshot-1",
    tenantId: "tenant-a",
    domain: "other.invalid",
    observedAt: "2026-08-19T00:00:00.000Z",
    trigger,
    records: [
      {
        recordKind: "dmarc",
        lookupName: "_dmarc.other.invalid",
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
        preference: null,
        errorCode: null,
      },
      {
        recordKind: "external-authorization",
        lookupName: `other.invalid._report._dmarc.${REPORTING}`,
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: "v=DMARC1;",
        preference: null,
        errorCode: null,
      },
    ],
  };
}

function dependencies(
  overrides: Partial<DomainHandlerDependencies> = {},
): DomainHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
    reportingDomain: REPORTING,
    domains: store(),
    snapshots: snapshots(),
    cleanup: cleanupStore(),
    createVerificationResolver: () => txtResolver({}),
    now: () => new Date("2026-08-18T12:00:00.000Z"),
    createReportToken: () => TOKEN,
    ...overrides,
  };
}

interface RecordShape {
  kind: string;
  name: string;
  type: string;
  value: string;
  publishedBy: string;
  rationale: string;
}

interface VerificationShape {
  status: string;
  checkedAt: string;
  records: RecordShape[];
  missingRecords: RecordShape[];
  tlsReporting?: {
    kind: string;
    required: boolean;
    name: string;
    expected: string;
    expectedDestinations: string[];
    observed: string[];
    status: string;
    checkedAt: string | null;
    detail: string;
  };
}

interface DetailShape {
  domain: string;
  reportAddress: string;
  health: Record<string, unknown> | null;
  requiredRecords: RecordShape[];
  verification: VerificationShape | null;
  intentionallyNonSending: boolean | null;
  recommendation: {
    evidenceAvailability: string;
    complete: boolean;
    group: { kind: string; records: unknown[] };
  };
}

async function dataOf(response: Response): Promise<unknown> {
  const body: { data?: unknown } = await response.json();
  return body.data;
}

describe("domain management API", () => {
  it("rejects an unauthenticated request before touching storage", async () => {
    const domains = store();
    const response = await handleDomainsRequest(
      new Request("https://dashboard.example.invalid/api/v1/domains"),
      dependencies({ domains }),
    );
    expect(response.status).toBe(401);
    expect(domains.list.mock.calls).toHaveLength(0);
  });

  it("lists monitored domains with their report address", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains"),
      dependencies({ domains: store([row()]) }),
    );
    expect(response.status).toBe(200);
    const data = (await dataOf(response)) as { domains: unknown[] };
    expect(data.domains).toEqual([
      {
        domain: "other.invalid",
        ingestMode: "central",
        reportingDomain: REPORTING,
        reportAddress: `${TOKEN}@${REPORTING}`,
        addedAt: "2026-08-18T00:00:00.000Z",
        reportExpectationStartedAt: "2026-08-18T00:00:00.000Z",
        isActive: true,
        intentionallyNonSending: null,
        health: null,
        observedDmarcPolicy: null,
      },
    ]);
  });

  it.each([
    { values: ["v=DMARC1; p=none", "unrelated TXT"], policy: "none" },
    { values: ["v=DMARC1; p=quarantine"], policy: "quarantine" },
    { values: ["v=DMARC1; p=reject; t=y"], policy: "reject" },
    { values: ["v=DMARC1; p=reject", "v=DMARC1; p=none"], policy: null },
    { values: [null], policy: null },
  ])(
    "returns the observed DMARC policy $policy from stored TXT answers $values",
    async ({ values, policy }) => {
      const stored = verifiedSnapshot();
      const records = stored.records.flatMap<DomainDnsSnapshot["records"][number]>((record) =>
        record.recordKind !== "dmarc"
          ? [record]
          : values.map((value, answerIndex) => ({
              ...record,
              answerIndex,
              value,
              state: value === null ? "unresolved" : "present",
            })),
      );
      const response = await handleDomainsRequest(
        request("/api/v1/domains"),
        dependencies({
          domains: store([row()]),
          snapshots: snapshots({ ...stored, records }),
          createVerificationResolver: () => {
            throw new Error("GET list must not resolve DNS");
          },
        }),
      );

      expect(response.status).toBe(200);
      await expect(dataOf(response)).resolves.toMatchObject({
        domains: [{ domain: "other.invalid", observedDmarcPolicy: policy }],
      });
    },
  );

  it("exposes a literal quote in stored DMARC as actionable and leaves the observed DMARC policy unknown", async () => {
    const value = '"v=DMARC1; p=reject",mailto:other@other.invalid;';
    const stored = verifiedSnapshot();
    const deps = dependencies({
      domains: store([row()]),
      snapshots: snapshots({
        ...stored,
        records: stored.records.map((record) =>
          record.recordKind === "dmarc" ? { ...record, value } : record,
        ),
      }),
    });

    const detail = await handleDomainsRequest(request("/api/v1/domains/other.invalid"), deps);
    const list = await handleDomainsRequest(request("/api/v1/domains"), deps);

    expect(detail.status).toBe(200);
    await expect(dataOf(detail)).resolves.toMatchObject({
      domain: {
        verification: {
          records: [
            { kind: "dmarc-policy", status: "mismatch", observed: [value], suggestedValue: null },
            { kind: "external-authorization", status: "published" },
          ],
        },
      },
    });
    expect(list.status).toBe(200);
    await expect(dataOf(list)).resolves.toMatchObject({
      domains: [
        {
          domain: "other.invalid",
          health: { status: "incomplete", actionNeededCount: 1, uncheckedCount: 0 },
          observedDmarcPolicy: null,
        },
      ],
    });
  });

  it("returns the stored delegation exit bundle for a monitored domain", async () => {
    const bundle = createDelegationExitBundle({
      domain: "other.invalid",
      dmarcRecord: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
      tlsRptRecord: `v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`,
      mtaStsPolicy: {
        id: "Policy1",
        mode: "testing",
        maxAgeSeconds: 86400,
        mxPatterns: ["mx.other.invalid"],
        publishedAt: "2026-08-18T01:00:00.000Z",
      },
      changeHistory: [],
    });
    const loadDelegationExitBundle = vi.fn(() => Promise.resolve(bundle));

    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/exit"),
      dependencies({
        domains: store([row()]),
        loadDelegationExitBundle,
      }),
    );

    expect(response.status).toBe(200);
    await expect(dataOf(response)).resolves.toEqual({ bundle });
    expect(loadDelegationExitBundle).toHaveBeenCalledWith("tenant-a", "other.invalid", {
      dmarcRecord: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
      tlsRptRecord: `v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`,
    });
  });

  it("rejects PATCH on a delegation exit route without mutating the domain", async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/exit", "PATCH", {
        isActive: false,
      }),
      dependencies({ domains }),
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(domains.update.mock.calls).toHaveLength(0);
  });

  it("keeps missing intent unknown and exposes a non-publishable recommendation", async () => {
    const legacyRow = row();
    delete legacyRow.intentionally_non_sending;
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid"),
      dependencies({ domains: store([legacyRow]) }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(data.domain.intentionallyNonSending).toBeNull();
    expect(data.domain.recommendation).toMatchObject({
      complete: false,
      group: { kind: "evidence-unavailable" },
    });
  });

  it("distinguishes retained report summaries whose parsed detail has expired", async () => {
    const domains = store([row()]);
    domains.reportEvidence = vi.fn(() =>
      Promise.resolve({
        observedMessageCount: 0,
        evidenceAvailability: "retention-expired" as const,
      }),
    );
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid"),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(data.domain.recommendation.evidenceAvailability).toBe("retention-expired");
  });

  it("persists an explicit non-sending assertion and returns the grouped hardening set", async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        intentionallyNonSending: true,
      }),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]).toEqual([
      "tenant-a",
      "other.invalid",
      "central",
      1,
      1,
      "2026-08-18T12:00:00.000Z",
    ]);
    expect(data.domain.intentionallyNonSending).toBe(true);
    expect(data.domain.recommendation).toMatchObject({
      complete: true,
      group: { kind: "non-sending-hardening" },
    });
    expect(data.domain.recommendation.group.records).toHaveLength(3);
  });

  it("allows intent to be cleared back to unknown without treating it as sending", async () => {
    const domains = store([row({ intentionally_non_sending: 1 })]);
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        intentionallyNonSending: null,
      }),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]?.[4]).toBeNull();
    expect(data.domain.intentionallyNonSending).toBeNull();
    expect(data.domain.recommendation.complete).toBe(false);
  });

  it("persists an explicit sending assertion without generating no-mail records", async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        intentionallyNonSending: false,
      }),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as {
      domain: DetailShape;
      change: { consequence: string };
    };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]?.[4]).toBe(0);
    expect(data.domain.intentionallyNonSending).toBe(false);
    expect(data.domain.recommendation).toMatchObject({
      complete: false,
      group: { kind: "evidence-unavailable" },
    });
    expect(data.change.consequence).toContain("marks the domain as sending");
  });

  it("projects stored health without resolving DNS and marks only results older than 36 hours stale", async () => {
    const createResolver = vi.fn(() => {
      throw new Error("GET list must not resolve DNS");
    });
    const snapshot = verifiedSnapshot();

    const response = await handleDomainsRequest(
      request("/api/v1/domains"),
      dependencies({
        domains: store([row()]),
        snapshots: snapshots(snapshot),
        createVerificationResolver: createResolver,
        now: () => new Date("2026-08-20T12:00:00.001Z"),
      }),
    );

    const data = (await dataOf(response)) as {
      domains: { health: Record<string, unknown> | null }[];
    };
    expect(data.domains[0]?.health).toEqual({
      status: "verified",
      observedAt: snapshot.observedAt,
      isStale: true,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 0,
      externalAuthorization: { required: true, status: "published" },
    });
    expect(createResolver).not.toHaveBeenCalled();
  });

  it("keeps action-needed and unchecked counts separate at the exact staleness boundary", async () => {
    const snapshot = verifiedSnapshot();
    const response = await handleDomainsRequest(
      request("/api/v1/domains"),
      dependencies({
        domains: store([row()]),
        snapshots: snapshots({
          ...snapshot,
          records: snapshot.records.map((record) =>
            record.recordKind === "dmarc"
              ? { ...record, state: "absent" as const, value: null }
              : {
                  ...record,
                  state: "unresolved" as const,
                  value: null,
                  errorCode: "dns-error",
                },
          ),
        }),
        now: () => new Date("2026-08-20T12:00:00.000Z"),
      }),
    );
    const data = (await dataOf(response)) as {
      domains: { health: Record<string, unknown> | null }[];
    };

    expect(data.domains[0]?.health).toMatchObject({
      status: "incomplete",
      isStale: false,
      actionNeededCount: 1,
      uncheckedCount: 1,
    });
  });

  it("adds a domain and returns the exact records to publish", async () => {
    const domains = store();
    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "Other.Invalid",
        ingestMode: "central",
      }),
      dependencies({ domains }),
    );
    expect(response.status).toBe(201);
    const data = (await dataOf(response)) as { domain: DetailShape };
    expect(data.domain.requiredRecords).toEqual([
      expect.objectContaining({
        kind: "dmarc-policy",
        name: "_dmarc.other.invalid",
        value: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
        publishedBy: "customer",
      }),
      expect.objectContaining({
        kind: "external-authorization",
        name: `other.invalid._report._dmarc.${REPORTING}`,
        publishedBy: "platform",
      }),
    ]);
    expect(data.domain.verification).toMatchObject({ status: "incomplete" });
  });

  it("previews an ingest-mode change without writing and states every DNS consequence", async () => {
    const domains = store([row()]);
    const authorizationDns = { reconcile: vi.fn() };

    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        ingestMode: "per-zone",
        preview: true,
      }),
      dependencies({ domains, authorizationDns }),
    );
    const data = (await dataOf(response)) as {
      change: Record<string, unknown>;
    };

    expect(response.status).toBe(200);
    expect(data.change).toMatchObject({
      currentIngestMode: "central",
      requestedIngestMode: "per-zone",
      currentIsActive: true,
      requestedIsActive: true,
      currentReportAddress: `${TOKEN}@${REPORTING}`,
      resultingReportAddress: "dmarc@other.invalid",
      effect: "report-address-changed",
      reportTokenPreserved: true,
    });
    expect(data.change.requiredRecordChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "update" }),
        expect.objectContaining({ action: "withdraw" }),
      ]),
    );
    expect(domains.update.mock.calls).toHaveLength(0);
    expect(authorizationDns.reconcile).not.toHaveBeenCalled();
  });

  it("rejects an unacknowledged report-address change without writing", async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        ingestMode: "per-zone",
      }),
      dependencies({ domains }),
    );

    expect(response.status).toBe(400);
    expect(domains.update.mock.calls).toHaveLength(0);
  });

  it("updates the row before withdrawing the obsolete platform record and preserves the report token", async () => {
    const order: string[] = [];
    const domains = store([row()]);
    domains.update.mockImplementationOnce(() => {
      order.push("update");
      return Promise.resolve(true);
    });
    const authorizationDns = {
      reconcile: vi.fn(() => {
        order.push("reconcile");
        return Promise.resolve({ status: "withdrawn" as const });
      }),
    };

    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        ingestMode: "per-zone",
        acknowledgeAddressChange: true,
      }),
      dependencies({ domains, authorizationDns }),
    );
    const data = (await dataOf(response)) as {
      domain: { reportAddress: string; ingestMode: string };
      authorizationPublication: { status: string };
    };

    expect(response.status).toBe(200);
    expect(data.authorizationPublication).toEqual({ status: "withdrawn" });
    expect(order.slice(0, 2)).toEqual(["update", "reconcile"]);
    expect(domains.update.mock.calls[0]).toEqual([
      "tenant-a",
      "other.invalid",
      "per-zone",
      1,
      null,
      "2026-08-18T12:00:00.000Z",
    ]);
    expect(data.domain).toMatchObject({
      ingestMode: "per-zone",
      reportAddress: "dmarc@other.invalid",
    });
  });

  it("deactivates without changing DNS and retains the existing report address", async () => {
    const domains = store([row()]);
    const authorizationDns = { reconcile: vi.fn() };
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", {
        isActive: false,
      }),
      dependencies({ domains, authorizationDns }),
    );
    const data = (await dataOf(response)) as {
      domain: { isActive: boolean; reportAddress: string };
      change: { consequence: string };
    };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]).toEqual([
      "tenant-a",
      "other.invalid",
      "central",
      0,
      null,
      "2026-08-18T12:00:00.000Z",
    ]);
    expect(data.domain).toMatchObject({
      isActive: false,
      reportAddress: `${TOKEN}@${REPORTING}`,
    });
    expect(data.change.consequence).toContain("changes no DNS");
    expect(authorizationDns.reconcile).not.toHaveBeenCalled();
  });

  it("rejects missing verification configuration before mutating the row", async () => {
    const domains = store([row()]);
    const missingResolver = { ...dependencies({ domains }) };
    delete missingResolver.createVerificationResolver;
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", { isActive: false }),
      missingResolver,
    );

    expect(response.status).toBe(500);
    expect(domains.update.mock.calls).toHaveLength(0);
  });

  it("reports a committed mutation as successful when its follow-up snapshot fails", async () => {
    const domains = store([row()]);
    const snapshotStore = snapshots(verifiedSnapshot());
    snapshotStore.persist.mockRejectedValueOnce(new Error("D1 unavailable"));
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "PATCH", { isActive: false }),
      dependencies({ domains, snapshots: snapshotStore }),
    );
    const data = (await dataOf(response)) as {
      domain: { isActive: boolean };
    };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls).toHaveLength(1);
    expect(data.domain.isActive).toBe(false);
  });

  it("inserts and publishes before snapshotting for response guidance", async () => {
    const order: string[] = [];
    const domains = store([], () => order.push("insert"));
    const snapshotStore = snapshots();
    snapshotStore.persist.mockImplementationOnce(() => {
      order.push("snapshot");
      return Promise.resolve();
    });
    const authorizationDns = {
      reconcile: vi.fn(() => {
        order.push("reconcile");
        return Promise.resolve({ status: "published" as const });
      }),
    };
    await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "other.invalid",
        ingestMode: "central",
      }),
      dependencies({
        domains,
        snapshots: snapshotStore,
        authorizationDns,
      }),
    );
    expect(order).toEqual(["insert", "reconcile", "snapshot"]);
  });

  it("captures and persists onboarding DNS before deriving guidance without a second lookup", async () => {
    const resolver = txtResolver({
      "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
      [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
    });
    const snapshotStore = snapshots();

    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "other.invalid",
        ingestMode: "central",
      }),
      dependencies({
        snapshots: snapshotStore,
        createVerificationResolver: () => resolver,
      }),
    );

    const persisted = snapshotStore.persist.mock.calls[0]?.[0] as DomainDnsSnapshot | undefined;
    expect(response.status).toBe(201);
    expect(persisted?.trigger).toBe("onboarding");
    expect((resolver.query as Mock).mock.calls).toHaveLength(
      new Set(persisted?.records.map((record) => `${record.lookupName}\u0000${record.recordType}`))
        .size,
    );
  });

  it.each(["published", "already-published", "denied", "unavailable", "not-required"] as const)(
    "returns the actual enrollment authorization outcome %s, separate from DNS verification",
    async (status) => {
      const authorizationDns = { reconcile: vi.fn(() => Promise.resolve({ status })) };
      const response = await handleDomainsRequest(
        request("/api/v1/domains", "POST", { domain: "other.invalid", ingestMode: "central" }),
        dependencies({ authorizationDns }),
      );
      const body =
        await response.json<
          ApiSuccess<{
            authorizationPublication: ReportAuthorizationDnsResult;
            domain: { health: DomainHealth };
          }>
        >();
      expect(response.status).toBe(201);
      expect(body.data.authorizationPublication).toEqual({ status });
      expect(body.data.domain.health.externalAuthorization.status).not.toBe("published");
    },
  );

  it.each(["absent", "throws"])(
    "reports unavailable instead of successful publishing when the capability %s",
    async (mode) => {
      const response = await handleDomainsRequest(
        request("/api/v1/domains", "POST", { domain: "other.invalid", ingestMode: "central" }),
        dependencies(
          mode === "absent"
            ? {}
            : {
                authorizationDns: {
                  reconcile: vi.fn(() => Promise.reject(new Error("provider unavailable"))),
                },
              },
        ),
      );
      expect(
        (
          await response.json<
            ApiSuccess<{ authorizationPublication: ReportAuthorizationDnsResult }>
          >()
        ).data.authorizationPublication,
      ).toEqual({
        status: "unavailable",
      });
    },
  );

  it("does not reconcile or verify another tenant's domain", async () => {
    const domains = store([{ ...row(), tenant_id: "tenant-b" }]);
    const authorizationDns = { reconcile: vi.fn() };
    const snapshotStore = snapshots();
    for (const [path, method, body] of [
      [
        "/api/v1/domains/other.invalid",
        "PATCH",
        { ingestMode: "per-zone", acknowledgeAddressChange: true },
      ],
      ["/api/v1/domains/other.invalid/verify", "POST", undefined],
    ] as const) {
      const response = await handleDomainsRequest(
        request(path, method, body),
        dependencies({ domains, authorizationDns, snapshots: snapshotStore }),
      );
      expect(response.status).toBe(404);
    }
    expect(authorizationDns.reconcile).not.toHaveBeenCalled();
    expect(snapshotStore.persist).not.toHaveBeenCalled();
    expect(domains.update).not.toHaveBeenCalled();
  });

  it("still returns the domain when the authorization DNS write fails", async () => {
    const authorizationDns = {
      reconcile: vi.fn(() => Promise.resolve({ status: "unavailable" as const })),
    };
    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "other.invalid",
        ingestMode: "central",
      }),
      dependencies({ authorizationDns }),
    );
    expect(response.status).toBe(201);
  });

  it("keeps the inserted domain repairable when snapshot persistence fails", async () => {
    const domains = store();
    const snapshotStore = snapshots();
    snapshotStore.persist.mockRejectedValueOnce(new Error("D1 unavailable"));

    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "other.invalid",
        ingestMode: "central",
      }),
      dependencies({ domains, snapshots: snapshotStore }),
    );

    expect(response.status).toBe(500);
    expect(domains.insert.mock.calls).toHaveLength(1);
    expect(snapshotStore.persist.mock.calls).toHaveLength(1);
  });

  it("delegates an internal reporting domain to the closed authorization capability", async () => {
    const authorizationDns = {
      reconcile: vi.fn(() => Promise.resolve({ status: "not-required" as const })),
    };
    await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "example.invalid",
        ingestMode: "central",
      }),
      dependencies({ authorizationDns }),
    );
    expect(authorizationDns.reconcile).toHaveBeenCalledWith("example.invalid");
  });

  it("rejects a duplicate domain and writes nothing", async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "other.invalid",
        ingestMode: "central",
      }),
      dependencies({ domains }),
    );
    expect(response.status).toBe(400);
    expect(domains.insert.mock.calls).toHaveLength(0);
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "error",
      error: {
        code: "invalid-request",
        message: "That domain is already monitored",
        detail: { domain: "That domain is already monitored." },
      },
    });
  });

  it("keeps API input rules and reports named errors without echoing the input", async () => {
    const domains = store();
    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", {
        domain: "https://example.invalid/path",
        ingestMode: "other",
      }),
      dependencies({ domains }),
    );
    expect(response.status).toBe(400);
    expect(domains.find).not.toHaveBeenCalled();
    expect(domains.insert).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: {
        detail: {
          domain: "Enter a domain such as example.invalid.",
          ingestMode: "Choose an ingest mode.",
        },
      },
    });
  });

  it.each([
    { domain: "other.invalid" },
    { domain: "other.invalid", ingestMode: "sideways" },
    { domain: "not a domain", ingestMode: "central" },
    { domain: "other.invalid", ingestMode: "central", extra: 1 },
  ])("rejects invalid add input %j", async (requestBody) => {
    const domains = store();
    const response = await handleDomainsRequest(
      request("/api/v1/domains", "POST", requestBody),
      dependencies({ domains }),
    );
    expect(response.status).toBe(400);
    expect(domains.insert.mock.calls).toHaveLength(0);
  });

  it("verifies published records against live DNS", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };
    expect(data.verification.status).toBe("verified");
    expect(data.verification.missingRecords).toEqual([]);
  });

  it("leaves routing incomplete when one of two DMARC records has the expected rua", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [
              "v=DMARC1; p=reject",
              `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
            ],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
          }),
      }),
    );
    expect(await dataOf(response)).toMatchObject({
      verification: { status: "incomplete", missingRecords: [{ name: "_dmarc.other.invalid" }] },
    });
  });

  it("persists an on-demand refresh and returns verification from that observation", async () => {
    const snapshotStore = snapshots();
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        snapshots: snapshotStore,
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };

    expect(response.status).toBe(200);
    expect(data.verification.status).toBe("verified");
    expect(snapshotStore.persist.mock.calls[0]?.[0]).toMatchObject({
      trigger: "on-demand",
    });
  });

  it("reads detail verification from the latest snapshot without resolving again", async () => {
    const createResolver = vi.fn(() => {
      throw new Error("GET detail must not resolve DNS");
    });
    const snapshotStore = snapshots(verifiedSnapshot());

    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid"),
      dependencies({
        domains: store([row()]),
        snapshots: snapshotStore,
        createVerificationResolver: createResolver,
      }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(response.status).toBe(200);
    expect(data.domain.verification).toMatchObject({ status: "verified" });
    expect(data.domain.health).toMatchObject({
      status: "verified",
      observedAt: "2026-08-19T00:00:00.000Z",
      isStale: false,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 0,
    });
    expect(createResolver).not.toHaveBeenCalled();
    expect(snapshotStore.latest.mock.calls).toEqual([["tenant-a", "other.invalid"]]);
  });

  it("keeps a detail read available when the stored snapshot domain is invalid", async () => {
    const snapshot = verifiedSnapshot();

    await expect(
      handleDomainsRequest(
        request("/api/v1/domains/other.invalid"),
        dependencies({
          domains: store([row()]),
          snapshots: snapshots({ ...snapshot, domain: "not a domain" }),
        }),
      ),
    ).resolves.toMatchObject({ status: 200 });
  });

  it("treats an inconclusive stored TXT response as unverifiable, not missing", async () => {
    const snapshot = verifiedSnapshot();
    const records = snapshot.records.map((record) =>
      record.recordKind === "dmarc"
        ? {
            ...record,
            state: "unresolved" as const,
            value: null,
            errorCode: "inconclusive-response",
          }
        : record,
    );
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid"),
      dependencies({
        domains: store([row()]),
        snapshots: snapshots({ ...snapshot, records }),
      }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(data.domain.verification?.status).toBe("unverifiable");
    expect(data.domain.verification?.missingRecords).toEqual([]);
  });

  it("names the exact missing record when DNS is incomplete", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };
    expect(data.verification.status).toBe("incomplete");
    expect(data.verification.missingRecords).toHaveLength(1);
    expect(data.verification.missingRecords.map((item) => item.name)).toEqual([
      "_dmarc.other.invalid",
    ]);
  });

  it("reports unverifiable rather than missing when DNS cannot be reached", async () => {
    const failing = {
      query: vi.fn(() => Promise.reject(new Error("resolver down"))),
    } as unknown as Resolver;
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () => failing,
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };
    expect(data.verification.status).toBe("unverifiable");
  });

  it("reports optional _smtp._tls status without turning a DMARC-only domain incomplete", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };

    expect(data.verification.status).toBe("verified");
    expect(data.verification.missingRecords).toEqual([]);
    expect(data.verification.tlsReporting).toMatchObject({
      kind: "tls-reporting",
      required: false,
      name: "_smtp._tls.other.invalid",
      status: "missing",
      expected: `v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`,
      expectedDestinations: [`mailto:${TOKEN}@${REPORTING}`],
      observed: [],
    });
  });

  it("accepts either the domain mailto address or configured HTTPS endpoint for _smtp._tls", async () => {
    const mailtoResponse = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
            "_smtp._tls.other.invalid": [`v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`],
          }),
      }),
    );
    const mailtoData = (await dataOf(mailtoResponse)) as { verification: VerificationShape };
    expect(mailtoData.verification.tlsReporting).toMatchObject({
      status: "published",
      observed: [`v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`],
    });

    const httpsResponse = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        hostedBimiPublicBaseUrl: "https://mta-sts.example.invalid",
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
            "_smtp._tls.other.invalid": ["v=TLSRPTv1; rua=https://mta-sts.example.invalid/v1/tls"],
          }),
      }),
    );
    const httpsData = (await dataOf(httpsResponse)) as { verification: VerificationShape };
    expect(httpsData.verification.tlsReporting).toMatchObject({
      status: "published",
      expectedDestinations: [
        `mailto:${TOKEN}@${REPORTING}`,
        "https://mta-sts.example.invalid/v1/tls",
      ],
    });
  });

  it("classifies mismatched and malformed _smtp._tls records as optional findings", async () => {
    const mismatchResponse = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
            "_smtp._tls.other.invalid": ["v=TLSRPTv1; rua=mailto:elsewhere@other.invalid"],
          }),
      }),
    );
    const mismatchData = (await dataOf(mismatchResponse)) as { verification: VerificationShape };
    expect(mismatchData.verification.status).toBe("verified");
    expect(mismatchData.verification.tlsReporting?.status).toBe("mismatch");

    const malformedResponse = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/verify", "POST"),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            "_dmarc.other.invalid": [`v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`],
            [`other.invalid._report._dmarc.${REPORTING}`]: ["v=DMARC1;"],
            "_smtp._tls.other.invalid": ["v=TLSRPTv1; rua=ftp://bad.invalid"],
          }),
      }),
    );
    const malformedData = (await dataOf(malformedResponse)) as { verification: VerificationShape };
    expect(malformedData.verification.status).toBe("verified");
    expect(malformedData.verification.tlsReporting?.status).toBe("malformed");
  });

  it("states the retention outcome when removing a domain", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "DELETE"),
      dependencies({ domains: store([row()]) }),
    );
    const data = (await dataOf(response)) as {
      removal: Record<string, unknown>;
    };
    expect(data.removal).toMatchObject({
      reportsRetained: 3,
      assessmentRunsRetained: 2,
      archiveRetained: true,
      ingestDisposition: "rejected-as-unknown",
    });
  });

  it("logs the failure class without the domain when removal throws", async () => {
    const domains = store([row()]);
    const cleanup = cleanupStore();
    cleanup.removeAndEnqueue.mockRejectedValueOnce(
      new Error("FOREIGN KEY failed for other.invalid"),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await handleDomainsRequest(
        request("/api/v1/domains/other.invalid", "DELETE"),
        dependencies({ domains, cleanup }),
      );

      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledOnce();
      const logged = String(log.mock.calls[0]?.[0]);
      expect(JSON.parse(logged)).toEqual({ event: "domain-removal-failed", errorClass: "Error" });
      expect(logged).not.toContain("other.invalid");
    } finally {
      log.mockRestore();
    }
  });

  it("accepts a DELETE request with an empty body stream", async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      new Request("https://dashboard.example.invalid/api/v1/domains/other.invalid", {
        method: "DELETE",
        headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
        body: new Uint8Array(),
      }),
      dependencies({ domains }),
    );

    expect(response.status).toBe(200);
  });

  it("removes the domain durably before recording provider deletion failure for retry", async () => {
    const domains = store([row()]);
    const cleanup = cleanupStore();
    const order: string[] = [];
    cleanup.removeAndEnqueue.mockImplementationOnce(() => {
      order.push("remove-and-enqueue");
      return Promise.resolve(true);
    });
    const authorizationDns = {
      reconcile: vi.fn(() => {
        order.push("reconcile");
        return Promise.resolve({ status: "unavailable" as const });
      }),
    };

    const response = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid", "DELETE"),
      dependencies({ domains, cleanup, authorizationDns }),
    );

    expect(response.status).toBe(200);
    expect(cleanup.removeAndEnqueue.mock.calls[0]).toEqual([
      "tenant-a",
      "other.invalid",
      expect.objectContaining({
        recordName: `other.invalid._report._dmarc.${REPORTING}`,
        recordValue: "v=DMARC1;",
      }),
    ]);
    expect(order).toEqual(["remove-and-enqueue", "reconcile"]);
  });

  it("returns not-found for a domain this tenant does not monitor", async () => {
    const response = await handleDomainsRequest(
      request("/api/v1/domains/absent.invalid"),
      dependencies({ domains: store([]) }),
    );
    expect(response.status).toBe(404);
  });

  it("rejects an unsupported method", async () => {
    const response = await handleDomainsRequest(request("/api/v1/domains", "PUT"), dependencies());
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, POST");
  });
});

describe("domain onboarding actions", () => {
  function setup(role: "operator" | "admin" | "viewer", verified = false) {
    const createRecord = vi.fn(async () => {});
    const query = vi.fn(async (name: string, type: string) => ({
      transport: "json",
      message: {
        Status: 0,
        Answer: verified
          ? [
              {
                name,
                type: type === "TXT" ? 16 : 5,
                TTL: 60,
                data:
                  type === "TXT"
                    ? "v=DMARC1; p=none; rua=mailto:" + TOKEN + "@" + REPORTING
                    : name + "." + REPORTING,
              },
            ]
          : [],
      },
    }));
    const deps = dependencies({
      domains: store([row()]),
      accessVerification: {
        verifyToken: async () =>
          attachAccessAuthorization(
            {},
            { identityKey: "test", role, source: "identity-role", bootstrapOpen: false },
          ),
      },
      createVerificationResolver: () => ({ query }) as unknown as Resolver,
      providerDns: {
        listZones: async () => [{ name: "other.invalid", id: "zone" }],
        listRecords: async () => [],
        createRecord,
      },
    });
    return {
      createRecord,
      query,
      post: (action: string) =>
        handleDomainsRequest(request("/api/v1/domains/other.invalid/" + action, "POST"), deps),
    };
  }
  it.each(["provider-dns", "hosted-mta-sts"])("denies viewers before %s", async (action) => {
    const { post, query, createRecord } = setup("viewer");
    expect((await post(action)).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
    expect(createRecord).not.toHaveBeenCalled();
  });
  it("publishes only customer records and requires recursive evidence", async () => {
    const { post, query, createRecord } = setup("operator");
    const response = await post("provider-dns");
    expect(response.status).toBe(200);
    expect(createRecord).toHaveBeenCalledExactlyOnceWith("zone", {
      type: "TXT",
      name: "_dmarc.other.invalid",
      value: "v=DMARC1; p=none; rua=mailto:" + TOKEN + "@" + REPORTING,
    });
    expect(query).toHaveBeenCalledWith("_dmarc.other.invalid", "TXT");
    expect(await response.json()).toMatchObject({
      data: { publication: { status: "unconfirmed" } },
    });
  });
  it("confirms a matching recursive TXT answer", async () => {
    const { post } = setup("admin", true);
    expect(await (await post("provider-dns")).json()).toMatchObject({
      data: { publication: { status: "confirmed" } },
    });
  });
  it("reports whether provider DNS publication is configured in domain detail without exposing credentials", async () => {
    const unconfigured = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid"),
      dependencies({ domains: store([row()]) }),
    );
    expect(unconfigured.status).toBe(200);
    expect(await dataOf(unconfigured)).toMatchObject({
      domain: { domain: "other.invalid", providerDnsConfigured: false },
    });

    const configured = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid"),
      dependencies({
        domains: store([row()]),
        providerDns: {
          listZones: async () => [],
          listRecords: async () => [],
          createRecord: async () => {},
        },
      }),
    );
    expect(configured.status).toBe(200);
    const bodyText = await configured.text();
    expect(JSON.parse(bodyText).data.domain.providerDnsConfigured).toBe(true);
    expect(bodyText).not.toContain("listZones");
  });
  it("returns out-of-scope and manual fallback outcomes from provider-dns", async () => {
    const outOfScopeResponse = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/provider-dns", "POST"),
      dependencies({
        domains: store([row()]),
        accessVerification: {
          verifyToken: async () =>
            attachAccessAuthorization(
              {},
              {
                identityKey: "test",
                role: "operator",
                source: "identity-role",
                bootstrapOpen: false,
              },
            ),
        },
        providerDns: {
          listZones: async () => [{ id: "unrelated", name: "unrelated.invalid" }],
          listRecords: async () => [],
          createRecord: async () => {},
        },
      }),
    );
    expect(outOfScopeResponse.status).toBe(200);
    expect(await dataOf(outOfScopeResponse)).toMatchObject({
      publication: { status: "zone-not-in-scope", domain: "other.invalid" },
    });

    const fallbackResponse = await handleDomainsRequest(
      request("/api/v1/domains/other.invalid/provider-dns", "POST"),
      dependencies({
        domains: store([row()]),
        accessVerification: {
          verifyToken: async () =>
            attachAccessAuthorization(
              {},
              {
                identityKey: "test",
                role: "operator",
                source: "identity-role",
                bootstrapOpen: false,
              },
            ),
        },
      }),
    );
    expect(fallbackResponse.status).toBe(200);
    expect(await dataOf(fallbackResponse)).toMatchObject({
      publication: { status: "raw-records", reason: "provider-unavailable" },
    });
  });
  it("reads all delegated names without assuming certificate readiness", async () => {
    const { post, query } = setup("admin", true);
    const response = await post("hosted-mta-sts");
    expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(3);
    expect(await response.json()).toMatchObject({
      data: { onboarding: { verification: { status: "verified" }, progress: { ready: false } } },
    });
  });
});
