import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createD1ManagedRecordRepository } from "../../src/dns/managed-records";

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
`;

function database(sqlite: DatabaseSync): D1Database {
  return {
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
