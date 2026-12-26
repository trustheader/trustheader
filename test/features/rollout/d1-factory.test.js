import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { RolloutView } from "../../../src/client/rollout.jsx";
import { createD1RolloutRepository } from "../../../src/features/rollout/repository.ts";
import { loadMigrations } from "../../support/migrated-database";

let sqlite;
afterEach(() => sqlite?.close());

it("exercises the rollout factory against the applied schema with history and configured rua", async () => {
  sqlite = new DatabaseSync(":memory:");
  loadMigrations(sqlite);
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'Fixture', '2026-01-01T00:00:00.000Z');
    INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      VALUES ('tenant-a', 'example.invalid', '2026-01-01T00:00:00.000Z', 'central', '${"a".repeat(48)}', 1);
  `);
  const snapshot = (id, observedAt, state, value) => {
    sqlite
      .prepare(
        "INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger) VALUES (?, ?, ?, ?, ?)",
      )
      .run("tenant-a", id, "example.invalid", observedAt, "scheduled");
    sqlite
      .prepare(
        "INSERT INTO domain_dns_snapshot_record (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key, answer_index, state, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("tenant-a", id, "dmarc", "_dmarc.example.invalid", "TXT", "", 0, state, value);
  };
  snapshot("old", "2026-01-01T00:00:00.000Z", "present", "v=DMARC1; p=reject");
  snapshot("lookup-gap", "2026-08-18T00:00:00.000Z", "unresolved", null);
  snapshot("recent", "2026-08-19T00:00:00.000Z", "present", "v=DMARC1; p=reject");
  const repository = createD1RolloutRepository(
    database(),
    undefined,
    () => new Date("2026-08-20T00:00:00.000Z"),
    "reports.example.invalid",
  );
  const [enforcing] = await repository.load("tenant-a");
  expect(enforcing.currentStage).toMatchObject({
    kind: "reject",
    daysInStage: 231,
    enteredAt: "2026-01-01T00:00:00.000Z",
  });
  expect(enforcing.impacts).toEqual([]);

  sqlite.exec(`
    INSERT INTO report (tenant_id, report_type, reporter_email, external_report_id, policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count)
      VALUES ('tenant-a', 'dmarc-aggregate', 'reporter@example.invalid', 'fixture', 'example.invalid', 1782864000, 1785542400, 'fixture.xml', 'rfc7489', '2026-08-01T00:00:00.000Z', 4);
    INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES
      ('tenant-a', '192.0.2.1', '2026-07-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
      ('tenant-a', '192.0.2.2', '2026-07-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
      ('tenant-a', '192.0.2.3', '2026-07-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z');
    INSERT INTO dmarc_row (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from) VALUES
      ('tenant-a', 1, '192.0.2.1', 37, 'reject', 'fail', 'fail', 'example.invalid'),
      ('tenant-a', 1, '192.0.2.1', 3, 'none', 'fail', 'fail', 'example.invalid'),
      ('tenant-a', 1, '192.0.2.2', 70, 'none', 'pass', 'fail', 'example.invalid'),
      ('tenant-a', 1, '192.0.2.3', 30, 'none', 'fail', 'pass', 'example.invalid');
    INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak) VALUES ('tenant-a', 'catalogue:fictional', 'Fictional Mail', 'catalogue', 0);
    INSERT INTO source_entity_address (tenant_id, source_ip, entity_key) VALUES
      ('tenant-a', '192.0.2.2', 'catalogue:fictional'), ('tenant-a', '192.0.2.3', 'catalogue:fictional');
  `);
  const [withReports] = await repository.load("tenant-a");
  expect(withReports.blockedSpoofing).toEqual([
    { sourceIp: "192.0.2.1", messageCount: 40, blockedMessages: 37 },
  ]);
  expect(withReports.senderRemediations).toEqual([]);
  expect(withReports.blockers.filter(({ kind }) => kind === "source-entity-decision")).toEqual([
    expect.objectContaining({
      severity: "warn",
      sourceEntityName: "Fictional Mail",
      messageCount: 100,
    }),
  ]);
  const rendered = renderToStaticMarkup(
    createElement(RolloutView, {
      assessments: [withReports],
      selectedDomain: withReports.policyDomain,
    }),
  );
  expect(rendered).toContain("Decision needed");
  expect(rendered).toContain("37 reported rejected or quarantined");
  expect(rendered).not.toContain("If p=reject had been enforced");
  expect(rendered).not.toContain("Decision recorded");

  sqlite.exec(`SAVEPOINT mixed_auth;
    UPDATE dmarc_row SET count=9223372036854775807 WHERE source_ip='192.0.2.2';
    UPDATE dmarc_row SET count=1,dkim_evaluated='unknown',spf_evaluated='fail' WHERE source_ip='192.0.2.3'`);
  const [mixed] = await repository.load("tenant-a");
  expect(mixed.blockers).toContainEqual(
    expect.objectContaining({
      kind: "source-entity-decision",
      severity: "critical",
      messageCount: Number.MAX_SAFE_INTEGER,
    }),
  );
  sqlite.exec("ROLLBACK TO mixed_auth; RELEASE mixed_auth");

  snapshot("missing", "2026-08-20T00:00:00.000Z", "absent", null);
  const [unpublished] = await repository.load("tenant-a");
  expect(unpublished.nextAction).toMatchObject({
    targetPolicy: "none",
    blocked: false,
    recordValue: `v=DMARC1; p=none; rua=mailto:${"a".repeat(48)}@reports.example.invalid`,
  });
  expect(unpublished.readiness.suitableForEnforcement).toBe(false);
  const unpublishedMarkup = renderToStaticMarkup(
    createElement(RolloutView, {
      assessments: [unpublished],
      selectedDomain: unpublished.policyDomain,
    }),
  );
  expect(unpublishedMarkup).toContain("Start monitoring");
  expect(unpublishedMarkup).toContain(`rua=mailto:${"a".repeat(48)}@reports.example.invalid`);
  expect(await repository.load("tenant-b")).toEqual([]);
});

it("chunks >100 domains, hoists platform source intelligence load, and bounds report observations by date window", async () => {
  sqlite = new DatabaseSync(":memory:");
  loadMigrations(sqlite);
  sqlite.exec(
    "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'Fixture', '2026-01-01T00:00:00.000Z');",
  );
  for (let index = 0; index < 105; index += 1) {
    sqlite
      .prepare(
        "INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES ('tenant-a', ?, '2026-01-01T00:00:00.000Z', 'central', ?, 1)",
      )
      .run(`d${String(index)}.example.invalid`, String(index).padStart(48, "a"));
  }
  // Insert one old report (> 120 days before 2026-08-20) and one recent report for d0.example.invalid
  sqlite.exec(`
    INSERT INTO report (tenant_id, report_type, reporter_email, external_report_id, policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count) VALUES
      ('tenant-a', 'dmarc-aggregate', 'reporter@example.invalid', 'old-rep', 'd0.example.invalid', 1767225600, 1767312000, 'old.xml', 'rfc7489', '2026-01-02T00:00:00.000Z', 1),
      ('tenant-a', 'dmarc-aggregate', 'reporter@example.invalid', 'new-rep', 'd0.example.invalid', 1786320000, 1786406400, 'new.xml', 'rfc7489', '2026-08-11T00:00:00.000Z', 1);
    INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES
      ('tenant-a', '192.0.2.10', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
      ('tenant-a', '192.0.2.20', '2026-08-10T00:00:00.000Z', '2026-08-11T00:00:00.000Z');
    INSERT INTO dmarc_row (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from) VALUES
      ('tenant-a', 1, '192.0.2.10', 99, 'none', 'fail', 'fail', 'd0.example.invalid'),
      ('tenant-a', 2, '192.0.2.20', 5, 'none', 'pass', 'pass', 'd0.example.invalid');
  `);

  const maxParams = { value: 0 };
  const instrumentedDb = {
    prepare(sql) {
      let bindings = [];
      const statement = {
        bind(...values) {
          bindings = values;
          if (values.length > maxParams.value) maxParams.value = values.length;
          return statement;
        },
        first: async () => sqlite.prepare(sql).get(...bindings) ?? null,
        all: async () => ({ success: true, results: sqlite.prepare(sql).all(...bindings) }),
      };
      return statement;
    },
  };
  let r2GetCalls = 0;
  const referenceData = {
    get: async () => {
      r2GetCalls += 1;
      return null;
    },
    put: async () => null,
    delete: async () => undefined,
  };

  const repository = createD1RolloutRepository(
    instrumentedDb,
    referenceData,
    () => new Date("2026-08-20T00:00:00.000Z"),
    "reports.example.invalid",
  );
  const assessments = await repository.load("tenant-a");
  expect(assessments).toHaveLength(105);
  expect(maxParams.value).toBeLessThan(100);
  // loadPlatformSourceIntelligence checks current + previous (at most 2 R2 gets) once, not 105x
  expect(r2GetCalls).toBeLessThanOrEqual(2);
  const d0 = assessments.find((item) => item.policyDomain === "d0.example.invalid");
  expect(d0?.impacts[0]?.observedMessages).toBe(5);
});

function database() {
  return {
    prepare(sql) {
      let bindings = [];
      const statement = {
        bind(...values) {
          bindings = values;
          return statement;
        },
        first: async () => sqlite.prepare(sql).get(...bindings) ?? null,
        all: async () => ({ success: true, results: sqlite.prepare(sql).all(...bindings) }),
      };
      return statement;
    },
  };
}
