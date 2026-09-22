import { describe, expect, it } from "vitest";
import type { DomainDnsSnapshot } from "../../src/domains/snapshot";
import {
  createDkimKeyObservationStore,
  DKIM_KEY_AGE_THRESHOLDS,
  type DkimKeyObservationDatabase,
  type DkimKeyObservationQuery,
  type DkimKeyObservationRow,
  type DkimSelectorDatabase,
  type DkimSelectorObservationRow,
  type DkimSelectorQuery,
  listDkimSelectorObservations,
  persistDkimKeyObservations,
} from "../../src/storage/dkim-selectors";

describe("stored DKIM selector observations", () => {
  it("returns each selector with its sending source and report window", async () => {
    const issuedQueries: DkimSelectorQuery[] = [];
    const database: DkimSelectorDatabase = {
      all(query: DkimSelectorQuery): Promise<readonly DkimSelectorObservationRow[]> {
        issuedQueries.push(query);
        return Promise.resolve([
          {
            domain: "example.invalid",
            selector: "rotating-2026",
            source_ip: "192.0.2.10",
            first_seen: 1_735_689_600,
            last_seen: 1_767_225_600,
            inclusion_origin: "authentically-included",
          },
          {
            domain: "example.invalid",
            selector: "rotating-2026",
            source_ip: "2001:db8::10",
            first_seen: 1_751_328_000,
            last_seen: 1_767_225_600,
            inclusion_origin: "operator-included",
          },
        ]);
      },
    };

    await expect(
      listDkimSelectorObservations(database, "default", "EXAMPLE.INVALID."),
    ).resolves.toEqual([
      {
        domain: "example.invalid",
        selector: "rotating-2026",
        sourceIp: "192.0.2.10",
        firstSeen: 1_735_689_600,
        lastSeen: 1_767_225_600,
        inclusionOrigin: "authentically-included",
      },
      {
        domain: "example.invalid",
        selector: "rotating-2026",
        sourceIp: "2001:db8::10",
        firstSeen: 1_751_328_000,
        lastSeen: 1_767_225_600,
        inclusionOrigin: "operator-included",
      },
    ]);
    expect(issuedQueries[0]?.params).toEqual(["default", "example.invalid"]);
    expect(issuedQueries[0]?.sql).toContain("auth.selector IS NOT NULL");
    expect(issuedQueries[0]?.sql).toContain(
      "report.authenticity_effective_disposition = 'include'",
    );
  });
});

describe("DKIM key observation history", () => {
  it("keeps tenant-scoped material rotations separate from unresolved gaps", async () => {
    const issuedQueries: DkimKeyObservationQuery[] = [];
    const database: DkimKeyObservationDatabase = {
      allDkimKeyObservations(query): Promise<readonly DkimKeyObservationRow[]> {
        issuedQueries.push(query);
        return Promise.resolve([
          keyRow({ observed_at: "2026-01-01T00:00:00.000Z", key_fingerprint: "key-a" }),
          keyRow({ observed_at: "2026-02-01T00:00:00.000Z", state: "unresolved" }),
          keyRow({ observed_at: "2026-03-01T00:00:00.000Z", key_fingerprint: "key-b" }),
        ]);
      },
    };

    const keys = await createDkimKeyObservationStore(database).list(
      "tenant-a",
      "EXAMPLE.INVALID.",
      new Date("2026-08-01T00:00:00.000Z"),
    );

    expect(issuedQueries[0]?.params).toEqual(["tenant-a", "example.invalid"]);
    expect(issuedQueries[0]?.sql).toContain("FROM dkim_key_observation");
    expect(keys).toEqual([
      expect.objectContaining({
        firstObservedAt: "2026-01-01T00:00:00.000Z",
        lastChangedAt: "2026-03-01T00:00:00.000Z",
        keyFingerprint: "key-b",
        ageDays: 212,
        ageGuidance: "plan-rotation",
        rotations: [
          {
            at: "2026-03-01T00:00:00.000Z",
            previousFingerprint: "key-a",
            fingerprint: "key-b",
          },
        ],
      }),
    ]);
  });

  it("excludes CNAME-delegated selectors from direct-key age warnings", async () => {
    const database: DkimKeyObservationDatabase = {
      allDkimKeyObservations: () =>
        Promise.resolve([
          keyRow({
            observed_at: "2025-01-01T00:00:00.000Z",
            answer_count: 0,
            key_fingerprint: null,
            cname_target: "selector.provider.invalid",
          }),
        ]),
    };

    const [key] = await createDkimKeyObservationStore(database).list(
      "tenant-a",
      "example.invalid",
      new Date("2026-08-01T00:00:00.000Z"),
    );

    expect(key).toMatchObject({
      providerManaged: true,
      cnameTarget: "selector.provider.invalid",
      ageDays: 577,
      ageGuidance: "provider-managed",
    });
    expect(DKIM_KEY_AGE_THRESHOLDS).toEqual({
      planRotationAfterDays: 180,
      rotateNowAfterDays: 365,
    });
  });
});

describe("DKIM key observation persistence", () => {
  it("persists a CNAME delegation without treating its followed TXT answer as a direct key", async () => {
    const prepared: { sql: string; params: readonly unknown[] }[] = [];
    const database = {
      prepare(sql: string) {
        return {
          bind(...params: readonly unknown[]) {
            const statement = { sql, params };
            prepared.push(statement);
            return statement;
          },
        };
      },
      batch: () => Promise.resolve([]),
    } as unknown as D1Database;
    const snapshot: DomainDnsSnapshot = {
      id: "snapshot-a",
      tenantId: "tenant-a",
      domain: "example.invalid",
      observedAt: "2026-08-19T00:00:00.000Z",
      trigger: "scheduled",
      records: [
        {
          recordKind: "dkim",
          lookupName: "selector-a._domainkey.example.invalid",
          recordType: "TXT",
          selectorKey: "selector-a",
          answerIndex: 0,
          state: "present",
          value: '"v=DKIM1; p=b25l"',
          preference: null,
          errorCode: null,
        },
        {
          recordKind: "dkim",
          lookupName: "selector-a._domainkey.example.invalid",
          recordType: "CNAME",
          selectorKey: "selector-a",
          answerIndex: 0,
          state: "present",
          value: "selector-a.provider.invalid.",
          preference: null,
          errorCode: null,
        },
      ],
    };

    await persistDkimKeyObservations(database, snapshot);

    expect(prepared).toHaveLength(1);
    expect(prepared[0]?.sql).toContain("INSERT INTO dkim_key_observation");
    expect(prepared[0]?.params).toEqual([
      "tenant-a",
      "snapshot-a",
      "example.invalid",
      "selector-a",
      "selector-a._domainkey.example.invalid",
      "2026-08-19T00:00:00.000Z",
      "present",
      0,
      null,
      "selector-a.provider.invalid",
    ]);
  });

  it("writes one truthful row for every direct, missing, and unresolved selector", async () => {
    const prepared: { params: readonly unknown[] }[] = [];
    const database = {
      prepare() {
        return {
          bind(...params: readonly unknown[]) {
            const statement = { params };
            prepared.push(statement);
            return statement;
          },
        };
      },
      batch: () => Promise.resolve([]),
    } as unknown as D1Database;
    const base = {
      recordKind: "dkim" as const,
      answerIndex: 0,
      preference: null,
      errorCode: null,
    };

    await persistDkimKeyObservations(database, {
      id: "snapshot-b",
      tenantId: "tenant-a",
      domain: "example.invalid",
      observedAt: "2026-08-20T00:00:00.000Z",
      trigger: "scheduled",
      records: [
        {
          ...base,
          lookupName: "direct._domainkey.example.invalid",
          recordType: "TXT",
          selectorKey: "direct",
          state: "present",
          value: '"v=DKIM1; k=rsa; p=b25l"',
        },
        {
          ...base,
          lookupName: "missing._domainkey.example.invalid",
          recordType: "TXT",
          selectorKey: "missing",
          state: "absent",
          value: null,
        },
        {
          ...base,
          lookupName: "unresolved._domainkey.example.invalid",
          recordType: "CNAME",
          selectorKey: "unresolved",
          state: "unresolved",
          value: null,
          errorCode: "dns-error",
        },
      ],
    });

    expect(prepared).toHaveLength(3);
    expect(prepared.find((item) => item.params[3] === "direct")?.params).toEqual([
      "tenant-a",
      "snapshot-b",
      "example.invalid",
      "direct",
      "direct._domainkey.example.invalid",
      "2026-08-20T00:00:00.000Z",
      "present",
      1,
      expect.stringMatching(/^[a-f0-9]{64}$/u),
      null,
    ]);
    expect(prepared.find((item) => item.params[3] === "missing")?.params.slice(6)).toEqual([
      "absent",
      0,
      null,
      null,
    ]);
    expect(prepared.find((item) => item.params[3] === "unresolved")?.params.slice(6)).toEqual([
      "unresolved",
      0,
      null,
      null,
    ]);
  });
});

function keyRow(overrides: Partial<DkimKeyObservationRow> = {}): DkimKeyObservationRow {
  return {
    domain: "example.invalid",
    selector: "mail-2026",
    lookup_name: "mail-2026._domainkey.example.invalid",
    observed_at: "2026-01-01T00:00:00.000Z",
    state: "present",
    answer_count: 1,
    key_fingerprint: "key-a",
    cname_target: null,
    ...overrides,
  };
}
