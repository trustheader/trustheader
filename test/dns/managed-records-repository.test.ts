import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/managed-records";
import { createD1DomainSnapshotStore } from "../../src/data/domain-snapshots";
import {
  createD1ManagedRecordRepository,
  createManagedRecordService,
  ManagedRecordNotFoundError,
} from "../../src/dns/managed-records";
import { migratedDatabase } from "../support/migrated-database";

describe("D1 managed-record history", () => {
  it("compares the latest two tenant snapshots and appends exact restore values", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(schema);
    sqlite.exec(`
      INSERT INTO tenant VALUES ('tenant-a');
      INSERT INTO domain_dns_snapshot VALUES
        ('tenant-a', 'old', 'example.invalid', '2026-08-23T00:00:00.000Z'),
        ('tenant-a', 'current', 'example.invalid', '2026-08-24T00:00:00.000Z');
      INSERT INTO domain_dns_snapshot_record VALUES
        ('tenant-a', 'old', 'spf', 'example.invalid', 'TXT', 0, 'present', 'v=spf1 -all'),
        ('tenant-a', 'current', 'spf', 'example.invalid', 'TXT', 0, 'present', 'v=spf1 ~all'),
        ('tenant-a', 'old', 'dmarc', '_dmarc.example.invalid', 'TXT', 0, 'present', 'v=DMARC1; p=reject'),
        ('tenant-a', 'current', 'dmarc', '_dmarc.example.invalid', 'TXT', 0, 'present', 'v=DMARC1; p=reject');
    `);
    const repository = createD1ManagedRecordRepository(database(sqlite));

    try {
      await expect(repository.loadComparison("tenant-a", "example.invalid")).resolves.toEqual({
        tenantId: "tenant-a",
        domain: "example.invalid",
        previousObservedAt: "2026-08-23T00:00:00.000Z",
        currentObservedAt: "2026-08-24T00:00:00.000Z",
        records: [
          {
            recordKind: "spf",
            recordName: "example.invalid",
            recordType: "TXT",
            previousState: "present",
            previousValues: ["v=spf1 -all"],
            currentState: "present",
            currentValues: ["v=spf1 ~all"],
          },
        ],
      });
      await repository.appendRestore({
        tenantId: "tenant-a",
        operationId: "01K3C000000000000000000001",
        domain: "example.invalid",
        recordName: "example.invalid",
        recordType: "TXT",
        previousValue: "v=spf1 ~all",
        newValue: "v=spf1 -all",
        actor: "operator@example.invalid",
        at: "2026-08-24T01:00:00.000Z",
      });
      await expect(
        repository.appendRestore({
          tenantId: "tenant-a",
          operationId: "01K3C000000000000000000001",
          domain: "example.invalid",
          recordName: "example.invalid",
          recordType: "TXT",
          previousValue: "v=spf1 ~all",
          newValue: "v=spf1 -all",
          actor: "operator@example.invalid",
          at: "2026-08-24T01:05:00.000Z",
        }),
      ).resolves.toBe("already-appended");
      expect(
        sqlite
          .prepare(
            `SELECT tenant_id, domain, at, source, action, record_name, record_type,
                    previous_value, new_value, actor
             FROM domain_change`,
          )
          .get(),
      ).toEqual({
        tenant_id: "tenant-a",
        domain: "example.invalid",
        at: "2026-08-24T01:00:00.000Z",
        source: "operator",
        action: "update",
        record_name: "example.invalid",
        record_type: "TXT",
        previous_value: "v=spf1 ~all",
        new_value: "v=spf1 -all",
        actor: "operator@example.invalid",
      });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM domain_change").get()).toEqual({
        count: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it("lists earlier stored changes after the newest DNS snapshot is unchanged", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES
          ('tenant-a', 'Tenant A', '2026-08-01T00:00:00.000Z'),
          ('tenant-b', 'Tenant B', '2026-08-01T00:00:00.000Z');
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES
          ('tenant-a', 'example.invalid', '2026-08-01T00:00:00.000Z', 'central', 'token-a', 1),
          ('tenant-a', 'other.invalid', '2026-08-01T00:00:00.000Z', 'central', 'token-b', 1),
          ('tenant-b', 'example.invalid', '2026-08-01T00:00:00.000Z', 'central', 'token-c', 1);
      `);
      const binding = database(sqlite);
      const snapshots = createD1DomainSnapshotStore(binding);
      const observedAt = (day: number) => `2026-08-${String(day).padStart(2, "0")}T00:00:00.000Z`;
      const persist = (
        day: number,
        value: string,
        tenantId = "tenant-a",
        domain = "example.invalid",
      ) => {
        const answers =
          day === 28 ? [value, "verification=fixture"] : ["verification=fixture", value];
        return snapshots.persist({
          id: `${domain}-${day}`,
          tenantId,
          domain,
          observedAt: observedAt(day),
          trigger: "scheduled",
          records: answers.map((answer, answerIndex) => ({
            recordKind: "spf",
            lookupName: domain,
            recordType: "TXT",
            selectorKey: "",
            answerIndex,
            state: "present",
            value: answer,
            preference: null,
            errorCode: null,
          })),
        });
      };
      for (let day = 1; day <= 28; day++) {
        await persist(
          day,
          day === 1
            ? "v=spf1 ?all"
            : day < 26
              ? "v=spf1 ~all"
              : day === 26
                ? "v=spf1 +all"
                : "v=spf1 -all",
        );
      }
      await persist(27, "v=spf1 redirect=foreign.invalid", "tenant-b");
      await persist(29, "v=spf1 redirect=other.invalid", "tenant-a", "other.invalid");
      sqlite.exec(`
        INSERT INTO domain_dns_snapshot_record
          (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
           answer_index, state, value) VALUES
          ('tenant-a', 'example.invalid-24', 'mta-sts', '_mta-sts.example.invalid', 'TXT', '', 0, 'present', 'v=STSv1; id=fixture'),
          ('tenant-a', 'example.invalid-25', 'mta-sts', '_mta-sts.example.invalid', 'TXT', '', 0, 'unresolved', NULL);
        PRAGMA query_only = ON;
      `);

      const response = await handle(
        new Request(
          "https://dashboard.example.invalid/api/v1/managed-records?policyDomain=example.invalid",
          {
            headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
          },
        ),
        {
          accessEnvironment: {
            ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
            ACCESS_POLICY_AUD: "a".repeat(32),
          },
          accessVerification: { verifyToken: async () => ({ email: "viewer@example.invalid" }) },
          tenantId: "tenant-a",
          reports: {} as never,
          managedRecords: createManagedRecordService(createD1ManagedRecordRepository(binding), []),
        },
      );

      const change = (day: number, before: string, after: string) => ({
        snapshotId: `example.invalid-${day}`,
        records: [
          {
            recordKey: "spf:TXT:example.invalid",
            recordKind: "spf",
            recordName: "example.invalid",
            recordType: "TXT",
            previous: {
              state: "present",
              values: ["verification=fixture", before],
              observedAt: observedAt(day - 1),
            },
            current: {
              state: "present",
              values: ["verification=fixture", after],
              observedAt: observedAt(day),
            },
          },
        ],
      });
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual({
        apiVersion: "v1",
        status: "ok",
        data: {
          policyDomain: "example.invalid",
          records: [],
          history: [
            change(27, "v=spf1 +all", "v=spf1 -all"),
            change(26, "v=spf1 ~all", "v=spf1 +all"),
          ],
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("omits unchecked lookups from the latest DNS comparison but keeps observed changes", async () => {
    const sqlite = migratedDatabase();
    const domain = "example.invalid";
    const tenantId = "tenant-a";
    const removedName = "example.invalid._report._dmarc.removed.invalid";
    const uncheckedName = "example.invalid._report._dmarc.unchecked.invalid";
    try {
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
          VALUES ('tenant-a', 'Tenant A', '2026-08-01T00:00:00.000Z');
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES ('tenant-a', 'example.invalid', '2026-08-01T00:00:00.000Z', 'central', 'token-a', 1);
        INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger) VALUES
          ('tenant-a', 'before', 'example.invalid', '2026-08-23T00:00:00.000Z', 'scheduled'),
          ('tenant-a', 'after', 'example.invalid', '2026-08-24T00:00:00.000Z', 'on-demand');
        INSERT INTO domain_dns_snapshot_record
          (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
           answer_index, state, value) VALUES
          ('tenant-a', 'before', 'dkim', 'earlier._domainkey.example.invalid', 'TXT', 'earlier', 0, 'present', 'v=DKIM1; p=fixture'),
          ('tenant-a', 'after', 'dkim', 'later._domainkey.example.invalid', 'CNAME', 'later', 0, 'present', 'selector.invalid.'),
          ('tenant-a', 'before', 'external-authorization', '${uncheckedName}', 'TXT', '', 0, 'present', 'v=DMARC1;'),
          ('tenant-a', 'before', 'external-authorization', '${removedName}', 'TXT', '', 0, 'present', 'v=DMARC1;'),
          ('tenant-a', 'after', 'external-authorization', '${removedName}', 'TXT', '', 0, 'absent', NULL),
          ('tenant-a', 'before', 'spf', 'example.invalid', 'TXT', '', 0, 'present', 'v=spf1 -all'),
          ('tenant-a', 'after', 'spf', 'example.invalid', 'TXT', '', 0, 'present', 'v=spf1 ~all');
        PRAGMA query_only = ON;
      `);
      const apply = vi.fn(() => {
        throw new Error("Unexpected DNS write");
      });
      const managedRecords = createManagedRecordService(
        createD1ManagedRecordRepository(database(sqlite)),
        [{ tenantId, recordKind: "external-authorization", apply }],
      );
      const response = await handle(
        new Request(
          `https://dashboard.example.invalid/api/v1/managed-records?policyDomain=${domain}`,
          { headers: { "cf-access-jwt-assertion": "verified-by-test-double" } },
        ),
        {
          accessEnvironment: {
            ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
            ACCESS_POLICY_AUD: "a".repeat(32),
          },
          accessVerification: { verifyToken: async () => ({ email: "viewer@example.invalid" }) },
          tenantId,
          reports: {} as never,
          managedRecords,
        },
      );

      if (response === null) throw new Error("Managed records route did not respond");
      expect(response.status).toBe(200);
      const { data } = await response.json<{ data: { records: unknown; history: unknown } }>();
      expect(data.records).toMatchObject([
        {
          recordKey: `external-authorization:TXT:${removedName}`,
          previous: { state: "present", values: ["v=DMARC1;"] },
          current: { state: "absent", values: [] },
          restore: { available: true, value: "v=DMARC1;" },
        },
        {
          recordKey: `spf:TXT:${domain}`,
          previous: { state: "present", values: ["v=spf1 -all"] },
          current: { state: "present", values: ["v=spf1 ~all"] },
        },
      ]);
      expect(data.history).toEqual([]);
      await expect(managedRecords.list(tenantId, domain)).resolves.toEqual(data.records);
      await expect(
        managedRecords.restore({
          tenantId,
          domain,
          recordKey: `external-authorization:TXT:${uncheckedName}`,
          expectedCurrentValues: [],
          actor: "operator@example.invalid",
          at: "2026-08-24T01:00:00.000Z",
          operationId: "01K3C000000000000000000004",
        }),
      ).rejects.toBeInstanceOf(ManagedRecordNotFoundError);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  it("retains the durable first-attempt time for a missing-ledger retry", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(schema);
    sqlite.exec("INSERT INTO tenant VALUES ('tenant-a')");
    const repository = createD1ManagedRecordRepository(database(sqlite));
    const reservation = {
      tenantId: "tenant-a",
      operationId: "01K3C000000000000000000002",
      name: "example.invalid",
      type: "TXT",
      expectedCurrent: ["v=spf1 ~all"],
      proposed: ["v=spf1 -all"],
    };
    try {
      const first = await repository.reserveOperation(reservation);
      expect(first.status).toBe("reserved");
      sqlite
        .prepare("UPDATE dns_operation SET state = 'read-back-ok' WHERE operation_id = ?")
        .run(reservation.operationId);
      const retry = await repository.reserveOperation(reservation);
      expect(retry).toEqual({ status: "already-verified", firstAttemptAt: first.firstAttemptAt });

      await repository.appendRestore({
        tenantId: reservation.tenantId,
        operationId: reservation.operationId,
        domain: "example.invalid",
        recordName: reservation.name,
        recordType: reservation.type,
        previousValue: reservation.expectedCurrent[0] ?? null,
        newValue: reservation.proposed[0] ?? "",
        actor: "operator@example.invalid",
        at: retry.firstAttemptAt,
      });
      expect(
        sqlite
          .prepare("SELECT at FROM domain_change WHERE change_id = ?")
          .get(reservation.operationId),
      ).toEqual({ at: first.firstAttemptAt });
    } finally {
      sqlite.close();
    }
  });
});

const schema = `
  CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
  CREATE TABLE domain_dns_snapshot (
    tenant_id TEXT NOT NULL,
    id TEXT NOT NULL,
    domain TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, id)
  );
  CREATE TABLE domain_dns_snapshot_record (
    tenant_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    record_kind TEXT NOT NULL,
    lookup_name TEXT NOT NULL,
    record_type TEXT NOT NULL,
    answer_index INTEGER NOT NULL,
    state TEXT NOT NULL,
    value TEXT
  );
  CREATE TABLE domain_change (
    tenant_id TEXT NOT NULL,
    change_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    at TEXT NOT NULL,
    source TEXT NOT NULL,
    action TEXT NOT NULL,
    record_name TEXT NOT NULL,
    record_type TEXT NOT NULL,
    previous_value TEXT,
    new_value TEXT,
    actor TEXT,
    PRIMARY KEY (tenant_id, change_id)
  );
  CREATE TABLE dns_operation (
    tenant_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    canonical_fingerprint TEXT NOT NULL,
    name TEXT NOT NULL,
    record_type TEXT NOT NULL,
    expected_current_json TEXT NOT NULL,
    proposed_json TEXT NOT NULL,
    first_attempt_at TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, operation_id)
  );
`;

function database(sqlite: DatabaseSync): D1Database {
  return {
    batch(statements: D1PreparedStatement[]) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const wrapped = {
        bind(...values: SQLInputValue[]) {
          bindings = values;
          return wrapped;
        },
        first() {
          return Promise.resolve(statement.get(...bindings) ?? null);
        },
        all() {
          return Promise.resolve({ results: statement.all(...bindings), success: true });
        },
        run() {
          const result = statement.run(...bindings);
          return Promise.resolve({
            success: true,
            meta: { changes: Number(result.changes) },
            results: [],
          });
        },
      };
      return wrapped;
    },
  } as unknown as D1Database;
}
