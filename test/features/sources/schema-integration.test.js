import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  applySourceDecision,
  loadSourceDecision,
  loadSourceDrilldown,
  loadSourceInventory,
  saveSourceLabel,
} from "../../../src/features/sources/repository";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("source projections against the applied schema", () => {
  it("executes the inventory and drilldown queries against migration 0001", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec("ALTER TABLE report ADD COLUMN authenticity_effective_disposition TEXT");
      sqlite.exec(`
        CREATE TABLE report_authenticity_override (
          tenant_id TEXT NOT NULL,
          report_id INTEGER NOT NULL,
          override_id TEXT NOT NULL,
          decision TEXT NOT NULL,
          reason TEXT NOT NULL,
          actor TEXT NOT NULL,
          at TEXT NOT NULL,
          commit_order INTEGER NOT NULL
        )
      `);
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
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec(
        readFileSync(join(repositoryRoot, "migrations/0009_source_decisions.sql"), "utf8"),
      );
      sqlite.exec(
        readFileSync(join(repositoryRoot, "migrations/0033_source_entities.sql"), "utf8"),
      );
      seedSourceHistory(sqlite);
      const database = sqliteSourceDatabase(sqlite);

      await expect(loadSourceDecision(database, "default", "192.0.2.45")).resolves.toMatchObject({
        decision: "unreviewed",
        decidedAt: null,
        decidedBy: null,
      });
      await expect(
        applySourceDecision(database, {
          tenantId: "default",
          sourceIp: "192.0.2.45",
          decision: "third-party",
          tags: ["transactional"],
          note: "Expected source",
          mutedUntil: "2026-08-20T12:00:00.000Z",
          forwardingVerdict: "confirmed",
          decidedAt: "2026-08-19T12:00:00.000Z",
          decidedBy: "service-token:schema-test",
        }),
      ).resolves.toMatchObject({
        decision: {
          decision: "third-party",
          tags: ["transactional"],
          decidedBy: "service-token:schema-test",
        },
        history: [
          {
            fromDecision: "unreviewed",
            toDecision: "third-party",
            tagsAdded: ["transactional"],
          },
        ],
      });
    } finally {
      sqlite.close();
    }
  });

  it("keeps sources observed only in excluded reports with zero analytics volume", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec("ALTER TABLE report ADD COLUMN authenticity_effective_disposition TEXT");
      sqlite.exec(`
        CREATE TABLE report_authenticity_override (
          tenant_id TEXT NOT NULL,
          report_id INTEGER NOT NULL,
          override_id TEXT NOT NULL,
          decision TEXT NOT NULL,
          reason TEXT NOT NULL,
          actor TEXT NOT NULL,
          at TEXT NOT NULL,
          commit_order INTEGER NOT NULL
        )
      `);
      seedSourceHistory(sqlite);
      sqlite.exec(`
        UPDATE report
        SET authenticity_effective_disposition = 'exclude'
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
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec("ALTER TABLE report ADD COLUMN authenticity_effective_disposition TEXT");
      sqlite.exec(`
        CREATE TABLE report_authenticity_override (
          tenant_id TEXT NOT NULL,
          report_id INTEGER NOT NULL,
          override_id TEXT NOT NULL,
          decision TEXT NOT NULL,
          reason TEXT NOT NULL,
          actor TEXT NOT NULL,
          at TEXT NOT NULL,
          commit_order INTEGER NOT NULL
        )
      `);
      seedSourceHistory(sqlite);
      sqlite.exec(`
        INSERT INTO report (
          id, tenant_id, report_type, reporter_org, reporter_email,
          external_report_id, policy_domain, period_start, period_end,
          r2_key, schema_generation, received_at, record_count,
          authenticity_effective_disposition
        ) VALUES (
          8, 'default', 'dmarc-aggregate', 'Example Receiver',
          'receiver@example.invalid', 'report-8', 'example.invalid',
          1787097600, 1787184000, 'raw/dmarc-aggregate/2026-08-19/example.xml',
          'v1', '2026-08-19T00:00:00.000Z', 1, 'include'
        ), (
          9, 'default', 'dmarc-aggregate', 'Example Receiver',
          'receiver@example.invalid', 'report-9', 'example.invalid',
          1787184000, 1787270400, 'raw/dmarc-aggregate/2026-08-20/example.xml',
          'v1', '2026-08-20T00:00:00.000Z', 1, 'exclude'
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
