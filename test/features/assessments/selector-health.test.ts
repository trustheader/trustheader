import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createAssessmentFeatureRepository } from "../../../src/features/assessments/repository";
import { projectSelectorSnapshotEvidence } from "../../../src/features/assessments/selector-health";

describe("selector snapshot evidence", () => {
  it("never reduces multiple TXT RRs and keeps key fields unknown", () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot("mail", "2026-08-18T00:00:00.000Z", "present", ["v=DKIM1; p=", "v=DKIM1; p=QUJD"]),
    ]);

    expect(selector).toMatchObject({
      state: "ambiguous",
      answerCount: 2,
      keyType: null,
      keyBits: null,
      isRevoked: null,
      isTestMode: null,
      flags: [],
    });
  });

  it("projects flags from one complete TXT record stored in the snapshot", () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot("mail", "2026-08-18T00:00:00.000Z", "present", [
        "v=DKIM1; k=rsa; p=MAkCAQMCAQE=; t=y",
      ]),
    ]);

    expect(selector).toMatchObject({
      state: "present",
      answerCount: 1,
      keyType: "rsa",
      keyBits: null,
      isRevoked: false,
      isTestMode: true,
      flags: ["y"],
    });
  });

  it("does not infer a valid key or flags from a literal quoted TXT value", () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot("mail", "2026-08-18T00:00:00.000Z", "present", ['"v=DKIM1; p=QUJD; t=y"']),
    ]);

    expect(selector).toMatchObject({
      state: "present",
      answerCount: 1,
      keyType: "unknown",
      isTestMode: null,
    });
  });

  it("keeps unresolved distinct from absent and skips it for rotation", () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot("mail", "2026-08-16T00:00:00.000Z", "present", ["p=QUJD"]),
      snapshot("mail", "2026-08-17T00:00:00.000Z", "unresolved", []),
      snapshot("mail", "2026-08-18T00:00:00.000Z", "present", ["p=REVG"]),
      snapshot("mail", "2026-08-19T00:00:00.000Z", "unresolved", []),
    ]);

    expect(selector).toMatchObject({
      state: "unresolved",
      answerCount: 0,
      firstObservedAt: "2026-08-16T00:00:00.000Z",
      lastChangedAt: "2026-08-18T00:00:00.000Z",
    });
  });

  it("orders histories by parsed timestamps and starts at the first present material snapshot", () => {
    const [selector] = projectSelectorSnapshotEvidence([
      snapshot("mail", "2026-08-17T23:30:00.000Z", "absent", []),
      snapshot("mail", "2026-08-18T00:00:00.000+01:00", "present", ["p=QUJD"]),
    ]);

    expect(selector).toMatchObject({
      state: "absent",
      firstObservedAt: "2026-08-18T00:00:00.000+01:00",
    });
  });

  it("does not call ed25519 or an unparseable key weak", () => {
    const evidence = projectSelectorSnapshotEvidence([
      snapshot("ed", "2026-08-18T00:00:00.000Z", "present", ["k=ed25519; p=not-base64"]),
      snapshot("broken", "2026-08-18T00:00:00.000Z", "present", ["k=rsa; p=not-base64"]),
    ]);

    expect(evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ selector: "ed", keyBits: null }),
        expect.objectContaining({ selector: "broken", keyBits: null }),
      ]),
    );
  });

  it("retains only the strongest recorded provenance claim", () => {
    const [selector] = projectSelectorSnapshotEvidence(
      [snapshot("mail", "2026-08-18T00:00:00.000Z", "absent", [])],
      [
        { selector: "mail", discoveredBy: "catalogue" },
        { selector: "mail", discoveredBy: "operator" },
        { selector: "mail", discoveredBy: "observed-in-report" },
      ],
    );

    expect(selector?.discoveredBy).toBe("observed-in-report");
  });
});

describe("selector snapshot storage reads", () => {
  it("preserves padded selector keys and absent or unresolved projection rows", async () => {
    const sqlite = selectorSnapshotDatabase();
    try {
      insertProjectedSnapshot(
        sqlite,
        "mail-padded",
        "2026-08-01T00:00:00.000Z",
        " MAIL ",
        "present",
        "p=padded",
      );
      insertProjectedSnapshot(
        sqlite,
        "mail-plain",
        "2026-08-02T00:00:00.000Z",
        "mail",
        "present",
        "p=plain",
      );
      insertProjectedSnapshot(
        sqlite,
        "mail-absent",
        "2026-08-03T00:00:00.000Z",
        "mail",
        "absent",
        null,
      );
      insertProjectedSnapshot(
        sqlite,
        "mail-unresolved",
        "2026-08-04T00:00:00.000Z",
        "mail",
        "unresolved",
        null,
      );

      const repository = createAssessmentFeatureRepository(
        {
          listAssessmentRuns: () => Promise.resolve([]),
          findAssessmentRun: () => Promise.resolve(null),
        },
        sqliteTenantDatabase(sqlite),
      );

      await expect(
        repository.listSelectorSnapshotHistory?.("tenant-a", "example.invalid"),
      ).resolves.toEqual([
        {
          selector: "mail",
          observedAt: "2026-08-01T00:00:00.000Z",
          state: "present",
          answers: ["p=padded"],
        },
        {
          selector: "mail",
          observedAt: "2026-08-02T00:00:00.000Z",
          state: "present",
          answers: ["p=plain"],
        },
        {
          selector: "mail",
          observedAt: "2026-08-03T00:00:00.000Z",
          state: "absent",
          answers: [],
        },
        {
          selector: "mail",
          observedAt: "2026-08-04T00:00:00.000Z",
          state: "unresolved",
          answers: [],
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("reads the newest twelve snapshots per selector from the bounded history projection", async () => {
    const sqlite = selectorSnapshotDatabase();
    try {
      const insertSnapshot = sqlite.prepare(
        `INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at)
         VALUES (?, ?, ?, ?)`,
      );
      const insertRecord = sqlite.prepare(
        `INSERT INTO domain_dns_snapshot_record
           (tenant_id, snapshot_id, record_kind, record_type, selector_key,
            answer_index, state, value)
         VALUES (?, ?, 'dkim', 'TXT', ?, ?, 'present', ?)`,
      );
      const insertHistory = sqlite.prepare(
        `INSERT INTO dkim_selector_snapshot_history
           (tenant_id, domain, selector_key, snapshot_id, observed_at)
         VALUES (?, ?, ?, ?, ?)`,
      );

      for (let index = 1; index <= 24; index += 1) {
        const snapshotId = `mail-${String(index)}`;
        const observedAt = `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`;
        insertSnapshot.run("tenant-a", snapshotId, "example.invalid", observedAt);
        insertRecord.run("tenant-a", snapshotId, "mail", 0, `mail-${String(index)}-a`);
        if (index > 12) {
          insertHistory.run("tenant-a", "example.invalid", "mail", snapshotId, observedAt);
        }
      }
      insertRecord.run("tenant-a", "mail-24", "mail", 1, "mail-24-b");

      const repository = createAssessmentFeatureRepository(
        {
          listAssessmentRuns: () => Promise.resolve([]),
          findAssessmentRun: () => Promise.resolve(null),
        },
        sqliteTenantDatabase(sqlite),
      );

      await expect(
        repository.listSelectorSnapshotHistory?.("tenant-a", "example.invalid"),
      ).resolves.toEqual(
        Array.from({ length: 12 }, (_, offset) => {
          const index = offset + 13;
          return {
            selector: "mail",
            observedAt: `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`,
            state: "present",
            answers: index === 24 ? ["mail-24-a", "mail-24-b"] : [`mail-${String(index)}-a`],
          };
        }),
      );
    } finally {
      sqlite.close();
    }
  });

  it("retains all TXT answers from exactly the newest twelve snapshots per selector", async () => {
    const sqlite = selectorSnapshotDatabase();
    try {
      const insertSnapshot = sqlite.prepare(
        `INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at)
         VALUES (?, ?, ?, ?)`,
      );
      const insertRecord = sqlite.prepare(
        `INSERT INTO domain_dns_snapshot_record
           (tenant_id, snapshot_id, record_kind, record_type, selector_key,
            answer_index, state, value)
         VALUES (?, ?, 'dkim', 'TXT', ?, ?, 'present', ?)`,
      );
      const insertHistory = sqlite.prepare(
        `INSERT INTO dkim_selector_snapshot_history
           (tenant_id, domain, selector_key, snapshot_id, observed_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (let index = 1; index <= 13; index += 1) {
        const snapshotId = `snapshot-${String(index)}`;
        const observedAt = `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`;
        insertSnapshot.run("tenant-a", snapshotId, "example.invalid", observedAt);
        insertRecord.run("tenant-a", snapshotId, "mail", 0, `mail-${String(index)}-a`);
        if (index >= 2) {
          insertHistory.run("tenant-a", "example.invalid", "mail", snapshotId, observedAt);
        }
        if (index === 13) {
          insertRecord.run("tenant-a", snapshotId, "mail", 1, "mail-13-b");
          insertRecord.run("tenant-a", snapshotId, "secondary", 0, "secondary-13-a");
          insertHistory.run("tenant-a", "example.invalid", "secondary", snapshotId, observedAt);
        }
      }

      const repository = createAssessmentFeatureRepository(
        {
          listAssessmentRuns: () => Promise.resolve([]),
          findAssessmentRun: () => Promise.resolve(null),
        },
        sqliteTenantDatabase(sqlite),
      );
      const snapshots = await repository.listSelectorSnapshotHistory?.(
        "tenant-a",
        "example.invalid",
      );

      expect(snapshots).toEqual([
        ...Array.from({ length: 12 }, (_, offset) => {
          const index = offset + 2;
          return {
            selector: "mail",
            observedAt: `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`,
            state: "present",
            answers: index === 13 ? ["mail-13-a", "mail-13-b"] : [`mail-${String(index)}-a`],
          };
        }),
        {
          selector: "secondary",
          observedAt: "2026-08-13T00:00:00.000Z",
          state: "present",
          answers: ["secondary-13-a"],
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("groups one ordered TXT RRset per snapshot and scopes provenance to its tenant", async () => {
    const captures: { sql: string; bindings: unknown[] }[] = [];
    const repository = createAssessmentFeatureRepository(
      {
        listAssessmentRuns: () => Promise.resolve([]),
        findAssessmentRun: () => Promise.resolve(null),
      },
      fakeDatabase(
        [
          {
            tenant_id: "tenant-a",
            snapshot_id: "snapshot-1",
            observed_at: "2026-08-18T00:00:00.000Z",
            selector_key: "mail",
            state: "present",
            answer_index: 0,
            value: "p=QUJD",
          },
          {
            tenant_id: "tenant-a",
            snapshot_id: "snapshot-1",
            observed_at: "2026-08-18T00:00:00.000Z",
            selector_key: "mail",
            state: "present",
            answer_index: 1,
            value: "p=REVG",
          },
        ],
        [
          {
            tenant_id: "tenant-a",
            selector: "mail",
            discovered_by: "operator",
          },
        ],
        captures,
      ),
    );

    await expect(
      repository.listSelectorSnapshotHistory?.("tenant-a", "Example.Invalid."),
    ).resolves.toEqual([
      {
        selector: "mail",
        observedAt: "2026-08-18T00:00:00.000Z",
        state: "present",
        answers: ["p=QUJD", "p=REVG"],
      },
    ]);
    await expect(
      repository.listSelectorDiscoveryClaims?.("tenant-a", "Example.Invalid."),
    ).resolves.toEqual([{ selector: "mail", discoveredBy: "operator" }]);
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid"]);
    expect(captures[0]?.sql).toContain("FROM dkim_selector_snapshot_history");
    expect(captures[0]?.sql).not.toContain("DENSE_RANK() OVER");
    expect(captures[0]?.sql).toContain("CROSS JOIN domain_dns_snapshot_record AS record");
    expect(captures[0]?.sql.match(/\bdomain_dns_snapshot\b/gu) ?? []).toHaveLength(0);
    expect(captures[0]?.sql.match(/\bdomain_dns_snapshot_record\b/gu)).toHaveLength(1);
    expect(captures[0]?.sql).toContain("retained.selector_key = lower(record.selector_key)");
    expect(captures[0]?.sql).not.toContain("lower(trim(record.selector_key))");
    expect(captures[0]?.sql).toContain("ORDER BY lower(record.selector_key)");
    expect(captures[1]?.bindings).toEqual(["tenant-a", "example.invalid"]);
    expect(captures[1]?.sql).toContain("FROM dkim_selector_provenance");
  });
});

function insertProjectedSnapshot(
  sqlite: DatabaseSync,
  snapshotId: string,
  observedAt: string,
  selector: string,
  state: "present" | "absent" | "unresolved",
  value: string | null,
) {
  sqlite
    .prepare(
      `INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run("tenant-a", snapshotId, "example.invalid", observedAt);
  sqlite
    .prepare(
      `INSERT INTO domain_dns_snapshot_record
         (tenant_id, snapshot_id, record_kind, record_type, selector_key,
          answer_index, state, value)
       VALUES (?, ?, 'dkim', 'TXT', ?, 0, ?, ?)`,
    )
    .run("tenant-a", snapshotId, selector, state, value);
  sqlite
    .prepare(
      `INSERT INTO dkim_selector_snapshot_history
         (tenant_id, domain, selector_key, snapshot_id, observed_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run("tenant-a", "example.invalid", selector.toLowerCase(), snapshotId, observedAt);
}

function snapshot(
  selector: string,
  observedAt: string,
  state: "present" | "absent" | "unresolved",
  answers: readonly string[],
) {
  return { selector, observedAt, state, answers } as const;
}

function fakeDatabase(
  snapshots: readonly Record<string, unknown>[],
  claims: readonly Record<string, unknown>[],
  captures: { sql: string; bindings: unknown[] }[],
) {
  let request = 0;
  return {
    prepare(sql: string) {
      return {
        bind(...bindings: unknown[]) {
          captures.push({ sql, bindings });
          const results = request === 0 ? snapshots : claims;
          request += 1;
          return { all: () => Promise.resolve({ results }) };
        },
      };
    },
  } as never;
}

function selectorSnapshotDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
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
      record_type TEXT NOT NULL,
      selector_key TEXT NOT NULL,
      answer_index INTEGER NOT NULL,
      state TEXT NOT NULL,
      value TEXT,
      PRIMARY KEY (tenant_id, snapshot_id, record_kind, record_type, selector_key, answer_index)
    );
    CREATE INDEX domain_dns_snapshot_by_tenant_domain_observed_at
      ON domain_dns_snapshot (tenant_id, domain, observed_at DESC, id DESC);
    CREATE INDEX domain_dns_snapshot_record_by_tenant_snapshot
      ON domain_dns_snapshot_record (tenant_id, snapshot_id, answer_index);
    CREATE TABLE dkim_selector_snapshot_history (
      tenant_id TEXT NOT NULL,
      domain TEXT NOT NULL,
      selector_key TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, domain, selector_key, snapshot_id)
    );
  `);
  return sqlite;
}

function sqliteTenantDatabase(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      let bindings: readonly (string | number | bigint | null)[] = [];
      const statement = {
        bind(...values: (string | number | bigint | null)[]) {
          bindings = values;
          return statement;
        },
        all() {
          return Promise.resolve({ results: sqlite.prepare(sql).all(...bindings) });
        },
      };
      return statement;
    },
  } as never;
}
