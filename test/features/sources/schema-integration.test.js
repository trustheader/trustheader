import { describe, expect, it } from "vitest";
import { createD1MonitoredDomainStore } from "../../../src/data/domains";
import { createD1ReportsFeatureRepository } from "../../../src/features/reports/repository";
import { loadSourceEntities } from "../../../src/features/sources/entities";
import {
  applySourceDecision,
  loadSourceDecision,
  loadSourceDrilldown,
  loadSourceInventory,
  saveSourceLabel,
} from "../../../src/features/sources/repository";
import { sourceSummaries } from "../../../src/mcp/source-entities";
import { migratedDatabase } from "../../support/migrated-database";

describe("source projections against the applied schema", () => {
  it("executes the inventory and drilldown queries against migration 0001", async () => {
    const sqlite = migratedDatabase();
    try {
      seedSourceHistory(sqlite);
      const database = sqliteSourceDatabase(sqlite);

      await saveSourceLabel(database, {
        tenantId: "default",
        sourceIp: "192.0.2.45",
        label: "transactional",
        note: "Updated operator note",
        isApproved: false,
        updatedAt: "2026-08-19T00:00:00.000Z",
      });

      await expect(loadSourceInventory(database, "default")).resolves.toMatchObject({
        sources: [{ ip: "192.0.2.45", asn: 64_500, messageCount: 40 }],
        truncated: false,
      });
      await expect(loadSourceDrilldown(database, "default", "192.0.2.45")).resolves.toMatchObject({
        data: {
          history: [
            {
              messageCount: 40,
              dkimAuthResults: [{ selector: "selector-a" }],
              spfAuthResults: [{ scope: "mfrom" }],
              overrideReasons: [{ value: "forwarded", recognised: true }],
            },
          ],
          labels: [
            {
              label: "transactional",
              note: "Updated operator note",
              isApproved: false,
              createdAt: "2026-08-17T00:00:00.000Z",
              updatedAt: "2026-08-19T00:00:00.000Z",
            },
          ],
        },
        forwarding: { label: "likely-forwarded" },
      });
    } finally {
      sqlite.close();
    }
  });

  it("persists a decision and history through additive migration 0009", async () => {
    const sqlite = migratedDatabase();
    try {
      seedSourceHistory(sqlite);
      const database = sqliteSourceDatabase(sqlite);

      await expect(loadSourceDecision(database, "default", "192.0.2.45")).resolves.toMatchObject({
        decision: "uncategorized",
        decidedAt: null,
        decidedBy: null,
      });
      await expect(
        applySourceDecision(database, {
          tenantId: "default",
          sourceIp: "192.0.2.45",
          decision: "forwarder",
          tags: ["transactional"],
          note: "Expected source",
          mutedUntil: "2026-08-20T12:00:00.000Z",
          forwardingVerdict: "confirmed",
          decidedAt: "2026-08-19T12:00:00.000Z",
          decidedBy: "service-token:schema-test",
        }),
      ).resolves.toMatchObject({
        decision: {
          decision: "forwarder",
          tags: ["transactional"],
          decidedBy: "service-token:schema-test",
        },
        history: [
          {
            fromDecision: "uncategorized",
            toDecision: "forwarder",
            tagsAdded: ["transactional"],
          },
        ],
      });
    } finally {
      sqlite.close();
    }
  });

  it("weights entity compliance before bounding counts on one or several addresses", async () => {
    const sqlite = migratedDatabase();
    try {
      seedSourceHistory(sqlite);
      sqlite.exec(`
        INSERT INTO source (tenant_id,ip,first_seen,last_seen)
          SELECT tenant_id,'192.0.2.46',first_seen,last_seen FROM source;
        INSERT INTO source_entity (tenant_id,entity_key,name,attribution,weak)
          VALUES ('default','example','Example','catalogue',0);
        INSERT INTO source_entity_address (tenant_id,entity_key,source_ip)
          SELECT tenant_id,'example',ip FROM source;
        UPDATE dmarc_row SET count=6000000000000000;
        INSERT INTO dmarc_row (tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from)
          VALUES ('default',7,'192.0.2.45',6000000000000000,'none','pass','fail','example.invalid'),
                 ('default',7,'192.0.2.45',6000000000000000,'none','fail','fail','example.invalid');
      `);
      const db = sqliteSourceDatabase(sqlite);
      const max = Number.MAX_SAFE_INTEGER;
      const reports = createD1ReportsFeatureRepository(reportDatabase(sqlite));
      const volume = await reports.getSourceVolume("default", "example.invalid", 1);
      expect.soft(volume.rows[0].alignedPassRate).toBeCloseTo(200 / 3);
      expect(volume.rows[0]).toMatchObject({ totalMessages: max, passMessages: max });
      for (const address of ["192.0.2.45", "192.0.2.46"]) {
        sqlite.prepare("UPDATE dmarc_row SET source_ip=? WHERE dkim_evaluated='fail'").run(address);
        const [entity] = await loadSourceEntities(db, "default");
        expect.soft(entity).toMatchObject({
          messageCount: max,
          compliancePercent: 66.67,
          showAddressesByDefault: true,
        });
        expect(
          entity.addresses.every(
            (row) =>
              Number.isSafeInteger(row.messageCount) && Number.isSafeInteger(row.passingMessages),
          ),
        ).toBe(true);
        expect
          .soft(await sourceSummaries(db, "default", { limit: 10, offset: 0 }))
          .toMatchObject([{ messageCount: max, compliancePercent: 66.67 }]);
      }
      sqlite.exec(
        `UPDATE dmarc_row SET count=1, dkim_evaluated='unknown' WHERE dkim_evaluated='fail'`,
      );
      const [mixed] = await loadSourceEntities(db, "default");
      expect.soft(mixed.showAddressesByDefault).toBe(true);
      expect.soft(mixed.compliancePercent).toBeLessThan(100);
      const [summary] = await sourceSummaries(db, "default", { limit: 10, offset: 0 });
      expect.soft(summary.compliancePercent).toBeLessThan(100);
      sqlite.exec("UPDATE dmarc_row SET count=0 WHERE count=1");
      expect(await loadSourceEntities(db, "default")).toMatchObject([
        { compliancePercent: 100, showAddressesByDefault: false },
      ]);
      sqlite.exec("UPDATE dmarc_row SET count=0");
      expect(await loadSourceEntities(db, "default")).toMatchObject([
        { messageCount: 0, compliancePercent: null },
      ]);
      expect(await sourceSummaries(db, "default", { limit: 10, offset: 0 })).toMatchObject([
        { messageCount: 0, compliancePercent: null },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps message totals bounded across projections and counts the long tail separately", async () => {
    const sqlite = migratedDatabase();
    try {
      seedSourceHistory(sqlite);
      sqlite.exec(`
        INSERT INTO source (tenant_id,ip,first_seen,last_seen)
          SELECT tenant_id,'192.0.2.46',first_seen,last_seen FROM source;
        INSERT INTO source_entity (tenant_id,entity_key,name,attribution,weak)
          VALUES ('default','example','Example','catalogue',0);
        INSERT INTO source_entity_address (tenant_id,entity_key,source_ip)
          SELECT tenant_id,'example',ip FROM source;
        UPDATE dmarc_row SET count = 9223372036854775807;
        INSERT INTO dmarc_row (tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from)
          VALUES ('default',7,'192.0.2.45',10,'none','fail','fail','example.invalid'),
                 ('default',7,'192.0.2.46',15,'none','pass','fail','example.invalid');
        INSERT INTO tenant VALUES ('other', 'Other', CURRENT_TIMESTAMP);
        INSERT INTO report (id,tenant_id,report_type,reporter_org,reporter_email,external_report_id,
                            policy_domain,period_start,period_end,r2_key,schema_generation,received_at,record_count)
          SELECT 8,'other',report_type,reporter_org,reporter_email,'report-8',policy_domain,period_start,
                 period_end,'raw/dmarc-aggregate/2026-08-18/other.xml',schema_generation,received_at,1
          FROM report WHERE tenant_id='default' AND id=7;
        INSERT INTO source (tenant_id,ip,first_seen,last_seen)
          SELECT 'other',ip,first_seen,last_seen FROM source WHERE tenant_id='default' AND ip='192.0.2.45';
        INSERT INTO source_entity (tenant_id,entity_key,name,attribution,weak)
          VALUES ('other','example','Example','catalogue',0);
        INSERT INTO source_entity_address (tenant_id,entity_key,source_ip)
          VALUES ('other','example','192.0.2.45');
        INSERT INTO dmarc_row (tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from)
          VALUES ('other',8,'192.0.2.45',23,'none','fail','fail','example.invalid');
      `);
      const db = sqliteSourceDatabase(sqlite);
      const max = Number.MAX_SAFE_INTEGER;
      const d1 = reportDatabase(sqlite);
      const reports = createD1ReportsFeatureRepository(d1);
      const domains = createD1MonitoredDomainStore(d1);
      await expect(domains.reportEvidence("other", "example.invalid")).resolves.toMatchObject({
        observedMessageCount: 23,
        inclusionMessageCounts: { unassessed: 23, operatorIncluded: 0, authenticallyIncluded: 0 },
      });
      await expect(domains.observedMessageCount("other", "example.invalid")).resolves.toBe(23);
      await expect(reports.getSourceVolume("other", "example.invalid", 1)).resolves.toMatchObject({
        rows: [{ totalMessages: 23, failMessages: 23 }],
        longTail: null,
      });
      await expect(loadSourceInventory(db, "other")).resolves.toMatchObject({
        sources: [{ messageCount: 23 }],
      });
      await expect(loadSourceEntities(db, "other")).resolves.toMatchObject([{ messageCount: 23 }]);
      await expect(sourceSummaries(db, "other", { limit: 10, offset: 0 })).resolves.toMatchObject([
        { messageCount: 23 },
      ]);
      await expect(reports.getSourceVolume("default", "example.invalid", 1)).resolves.toMatchObject(
        {
          rows: [{ totalMessages: max, passMessages: max, failMessages: 10 }],
          longTail: { totalMessages: 15, passMessages: 15 },
        },
      );
      await expect(domains.reportEvidence("default", "example.invalid")).resolves.toMatchObject({
        observedMessageCount: max,
        inclusionMessageCounts: { unassessed: max },
      });
      await expect(loadSourceInventory(db, "default")).resolves.toMatchObject({
        sources: [{ messageCount: max }, { messageCount: 15 }],
      });
      await expect(loadSourceEntities(db, "default")).resolves.toMatchObject([
        { messageCount: max, authenticityOrigins: { unassessed: max } },
      ]);
      await expect(sourceSummaries(db, "default", { limit: 10, offset: 0 })).resolves.toMatchObject(
        [{ messageCount: max }],
      );
    } finally {
      sqlite.close();
    }
  });

  it("keeps sources observed only in excluded reports with zero analytics volume", async () => {
    const sqlite = migratedDatabase();
    try {
      seedSourceHistory(sqlite);
      sqlite.exec(`
        UPDATE report
        SET authenticity_confidence_score = 0, authenticity_flagged = 1,
          authenticity_excluded_by_default = 1, authenticity_effective_disposition = 'exclude'
        WHERE tenant_id = 'default' AND id = 7
      `);

      await expect(
        loadSourceInventory(sqliteSourceDatabase(sqlite), "default"),
      ).resolves.toMatchObject({
        sources: [{ ip: "192.0.2.45", messageCount: 0 }],
        truncated: false,
      });
    } finally {
      sqlite.close();
    }
  });

  it("keeps inventory inclusion origins mutually exclusive", async () => {
    const sqlite = migratedDatabase();
    try {
      seedSourceHistory(sqlite);
      sqlite.exec(`
        INSERT INTO report (
          id, tenant_id, report_type, reporter_org, reporter_email,
          external_report_id, policy_domain, period_start, period_end,
          r2_key, schema_generation, received_at, record_count,
          authenticity_confidence_score, authenticity_flagged,
          authenticity_excluded_by_default, authenticity_effective_disposition
        ) VALUES (
          8, 'default', 'dmarc-aggregate', 'Example Receiver',
          'receiver@example.invalid', 'report-8', 'example.invalid',
          1787097600, 1787184000, 'raw/dmarc-aggregate/2026-08-19/example.xml',
          'v1', '2026-08-19T00:00:00.000Z', 1, 100, 0, 0, 'include'
        ), (
          9, 'default', 'dmarc-aggregate', 'Example Receiver',
          'receiver@example.invalid', 'report-9', 'example.invalid',
          1787184000, 1787270400, 'raw/dmarc-aggregate/2026-08-20/example.xml',
          'v1', '2026-08-20T00:00:00.000Z', 1, 0, 1, 1, 'exclude'
        );
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
        ) VALUES
          (12, 'default', 8, '192.0.2.45', 10, 'none', 'pass', 'pass',
           'example.invalid', 'bounce.invalid', 'recipient.example.invalid'),
          (13, 'default', 9, '192.0.2.45', 5, 'none', 'pass', 'pass',
           'example.invalid', 'bounce.invalid', 'recipient.example.invalid');
        INSERT INTO report_authenticity_override (
          tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
        ) VALUES (
          'default', 9, 'override-9', 'include', 'Reviewed', 'operator@example.invalid',
          '2026-08-20T00:01:00.000Z', 1
        );
      `);

      await expect(
        loadSourceInventory(sqliteSourceDatabase(sqlite), "default"),
      ).resolves.toMatchObject({
        sources: [
          {
            ip: "192.0.2.45",
            messageCount: 55,
            authenticityOrigins: {
              authenticallyIncluded: 10,
              operatorIncluded: 5,
              unassessed: 40,
            },
          },
        ],
        truncated: false,
      });
    } finally {
      sqlite.close();
    }
  });
});

function reportDatabase(sqlite) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        bind: (...args) => ({
          first: async () => statement.get(...args),
          all: async () => ({ results: statement.all(...args) }),
        }),
      };
    },
  };
}

function sqliteSourceDatabase(sqlite) {
  return {
    first(query) {
      return Promise.resolve(sqlite.prepare(query.sql).get(...query.params) ?? null);
    },
    all(query) {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    run(query) {
      sqlite.prepare(query.sql).run(...query.params);
      return Promise.resolve();
    },
    batch(queries) {
      sqlite.exec("BEGIN");
      const results = [];
      try {
        for (const query of queries) {
          const result = sqlite.prepare(query.sql).run(...query.params);
          results.push({ changes: Number(result.changes) });
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return Promise.resolve(results);
    },
  };
}

function seedSourceHistory(sqlite) {
  sqlite.exec(`
    INSERT INTO source (
      tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
      classification, first_seen, last_seen
    ) VALUES (
      'default', '192.0.2.45', 'mail.example.invalid', 1, 64500,
      'Example Network', NULL, NULL,
      '2026-08-17T00:00:00.000Z', '2026-08-18T00:00:00.000Z'
    );
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end,
      r2_key, schema_generation, received_at, record_count
    ) VALUES (
      7, 'default', 'dmarc-aggregate', 'Example Receiver',
      'receiver@example.invalid', 'report-7', 'example.invalid',
      1787011200, 1787097600, 'raw/dmarc-aggregate/2026-08-18/example.xml',
      'v1', '2026-08-18T00:00:00.000Z', 1
    );
    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
    ) VALUES (
      11, 'default', 7, '192.0.2.45', 40, 'none', 'pass', 'fail',
      'example.invalid', 'bounce.invalid', 'recipient.example.invalid'
    );
    INSERT INTO dmarc_auth_dkim (
      tenant_id, dmarc_row_id, domain, selector, result, human_result
    ) VALUES ('default', 11, 'example.invalid', 'selector-a', 'pass', NULL);
    INSERT INTO dmarc_auth_spf (
      tenant_id, dmarc_row_id, domain, scope, result
    ) VALUES ('default', 11, 'bounce.invalid', 'mfrom', 'pass');
    INSERT INTO dmarc_override (
      tenant_id, dmarc_row_id, reason_type, comment
    ) VALUES ('default', 11, 'forwarded', NULL);
    INSERT INTO source_label (
      tenant_id, source_ip, label, note, is_approved, created_at, updated_at
    ) VALUES (
      'default', '192.0.2.45', 'transactional', 'Expected sender', 1,
      '2026-08-17T00:00:00.000Z', '2026-08-18T00:00:00.000Z'
    );
  `);
}
