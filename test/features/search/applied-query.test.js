import { expect, it } from "vitest";
import { createD1SearchRepository } from "../../../src/features/search/repository.ts";
import { migratedDatabase } from "../../support/migrated-database";

it("matches stored AS names and PTR with literal escaping and tenant-colliding IPs on the applied schema", async () => {
  const sqlite = migratedDatabase();
  try {
    sqlite.exec(`INSERT INTO tenant VALUES ('tenant-a', 'A', CURRENT_TIMESTAMP), ('tenant-b', 'B', CURRENT_TIMESTAMP);
      INSERT INTO source (tenant_id, ip, as_org, ptr, first_seen, last_seen) VALUES
      ('tenant-a', '192.0.2.7', 'Example Transit', 'mail.example.invalid', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('tenant-b', '192.0.2.7', 'Foreign Transit', 'foreign.example.invalid', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('tenant-a', '192.0.2.8', 'Literal_% Transit', NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`);
    expect(
      sqlite
        .prepare("PRAGMA table_info(source)")
        .all()
        .map((row) => row.name),
    ).toEqual(expect.arrayContaining(["as_org", "ptr"]));
    const repository = createD1SearchRepository({
      prepare(sql) {
        let values = [];
        const statement = {
          bind(...bindings) {
            values = bindings;
            return statement;
          },
          async all() {
            return { results: sqlite.prepare(sql).all(...values) };
          },
          async first() {
            return sqlite.prepare(sql).get(...values) ?? null;
          },
          async run() {
            return sqlite.prepare(sql).run(...values);
          },
        };
        return statement;
      },
    });
    for (const query of ["example transit", "MAIL.EXAMPLE.INVALID"]) {
      const result = await repository.search("tenant-a", query);
      expect(result.groups[1].results.map((item) => item.label)).toEqual(["192.0.2.7"]);
    }
    for (const query of ["Foreign Transit", "foreign.example.invalid"]) {
      expect((await repository.search("tenant-a", query)).totalResults).toBe(0);
      expect((await repository.search("tenant-b", query)).groups[1].results).toHaveLength(1);
    }
    expect(
      (await repository.search("tenant-a", "_%")).groups[1].results.map((item) => item.label),
    ).toEqual(["192.0.2.8"]);
    expect((await repository.search("tenant-a", "192.0.2.0/24")).groups[1].results).toHaveLength(2);
  } finally {
    sqlite.close();
  }
});
