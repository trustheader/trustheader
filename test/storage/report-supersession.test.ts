import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TrustedAuthenticationEvidence } from "../../src/ingest/authenticity-provenance";
import { parseAggregateReport } from "../../src/ingest/parse/aggregate";
import {
  type AggregateReportInput,
  type ReportDatabase,
  reportIsSupersededSql,
  writeAggregateReport,
} from "../../src/storage/report-writer";
import { migratedDatabase } from "../support/migrated-database";

const RECEIVED_AT = "2026-08-19T00:00:00.000Z";
const UPLOADED: TrustedAuthenticationEvidence = {
  provenance: { source: "operator-upload", sourceEventId: null, observedAt: RECEIVED_AT },
  senderAuthentication: "unknown",
  spfAligned: null,
  dkimAligned: null,
  reasonCode: "operator-upload",
};
const VERIFIED: TrustedAuthenticationEvidence = {
  provenance: { source: "arc-sealed-receipt", sourceEventId: "seal-1", observedAt: RECEIVED_AT },
  senderAuthentication: "pass",
  spfAligned: true,
  dkimAligned: true,
  reasonCode: "arc-sealed-verdict",
};

let sqlite: DatabaseSync;
let nextId: number;

beforeEach(() => {
  sqlite = migratedDatabase();
  nextId = 1_000;
  sqlite.exec(`
    INSERT OR IGNORE INTO tenant (tenant_id, name, created_at)
    VALUES ('default', 'Default', '2026-08-18T00:00:00.000Z');
    INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
    VALUES ('default', 'example.invalid', '2026-08-18T00:00:00.000Z', 'central', '${"a".repeat(48)}', 1);
  `);
});
afterEach(() => sqlite.close());

describe("aggregate report identity", () => {
  it.each([
    ["an operator upload", UPLOADED],
    ["a verified report", VERIFIED],
  ])("lets %s replace an untrusted report and keeps the untrusted one", async (_name, evidence) => {
    const forged = await store("forged", 900);
    expect(forged).toMatchObject({ status: "stored", rollups: [] });

    const genuine = await store("genuine", 7, evidence);
    expect(genuine).toMatchObject({ status: "stored", rollups: [{ messageCount: 7 }] });

    expect(reports()).toEqual([
      {
        r2_key: key("forged"),
        external_report_id: `report-1 [superseded by report ${String(genuine.reportId)}]`,
        disposition: "exclude",
        messages: 900,
      },
      {
        r2_key: key("genuine"),
        external_report_id: "report-1",
        disposition: "include",
        messages: 7,
      },
    ]);

    expect(
      sqlite.prepare(`SELECT id FROM report WHERE ${reportIsSupersededSql}`).all(),
    ).toMatchObject([{ id: forged.reportId }]);

    // Neither a resent forgery nor a second genuine copy takes the identity again.
    for (const [name, again] of [
      ["forged-again", undefined],
      ["genuine-again", evidence],
    ] as const) {
      await expect(store(name, 5, again)).resolves.toMatchObject({
        status: "duplicate",
        reportId: genuine.reportId,
      });
    }
    expect(reports()).toHaveLength(2);
  });

  it("keeps an untrusted report against another untrusted one", async () => {
    const first = await store("first", 1);
    await expect(store("second", 2)).resolves.toMatchObject({
      status: "duplicate",
      reportId: first.reportId,
    });
  });

  it("keeps a redelivered receipt as a duplicate of itself", async () => {
    const first = await store("same", 1);
    await expect(store("same", 1, VERIFIED)).resolves.toMatchObject({
      status: "duplicate",
      reportId: first.reportId,
    });
  });

  it("keeps a report that an operator chose to include", async () => {
    const first = await store("first", 1);
    sqlite.exec("UPDATE report SET authenticity_effective_disposition = 'include'");
    await expect(store("second", 2, UPLOADED)).resolves.toMatchObject({
      status: "duplicate",
      reportId: first.reportId,
    });
  });

  it("retries when an untrusted report takes the identity during a trusted write", async () => {
    const real = database();
    let raced = false;
    const racing: ReportDatabase = {
      ...real,
      async batch(commands) {
        if (!raced) {
          raced = true;
          await store("forged", 900);
        }
        return real.batch(commands);
      },
    };
    await expect(
      writeAggregateReport(racing, input("genuine", 7, UPLOADED), ids()),
    ).rejects.toThrow("UNIQUE constraint failed");
    await expect(store("genuine", 7, UPLOADED)).resolves.toMatchObject({ status: "stored" });
  });
});

const key = (name: string): string => `raw/unknown/2026-08-19/${name}.eml`;
const ids = () => ({ idGenerator: () => (nextId += 1) });

function store(name: string, count: number, evidence?: TrustedAuthenticationEvidence) {
  return writeAggregateReport(database(), input(name, count, evidence), ids()) as Promise<{
    status: string;
    reportId: number;
  }>;
}

function input(
  name: string,
  count: number,
  authenticationEvidence?: TrustedAuthenticationEvidence,
): AggregateReportInput {
  const parsed = parseAggregateReport(`<feedback>
    <report_metadata><org_name>Reporter</org_name><email>reports@receiver.example.invalid</email>
      <report_id>report-1</report_id>
      <date_range><begin>1786924800</begin><end>1787011200</end></date_range></report_metadata>
    <policy_published><domain>example.invalid</domain><p>none</p></policy_published>
    <record><row><source_ip>192.0.2.1</source_ip><count>${String(count)}</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
      <identifiers><header_from>example.invalid</header_from></identifiers><auth_results/></record>
  </feedback>`);
  if (!parsed.ok || parsed.data === null) throw new Error("synthetic report did not parse");
  return {
    tenantId: "default",
    r2Key: key(name),
    receivedAt: RECEIVED_AT,
    schemaGeneration: parsed.schemaGeneration,
    rawSize: 1,
    sha256: "a".repeat(64),
    envelopeFrom: "bounce@receiver.example.invalid",
    warnings: [],
    report: parsed.data,
    ...(authenticationEvidence === undefined ? {} : { authenticationEvidence }),
  };
}

function reports() {
  return sqlite
    .prepare(`
      SELECT r2_key, external_report_id, authenticity_effective_disposition AS disposition,
        (SELECT SUM(count) FROM dmarc_row WHERE report_id = report.id) AS messages
      FROM report ORDER BY id
    `)
    .all()
    .map((row) => ({ ...row }));
}

function database(): ReportDatabase {
  const values = (params: readonly unknown[]) => params as readonly SQLInputValue[];
  return {
    first: <T>(command: { sql: string; params: readonly unknown[] }) =>
      Promise.resolve(
        (sqlite.prepare(command.sql).get(...values(command.params)) ?? null) as T | null,
      ),
    all: <T>(command: { sql: string; params: readonly unknown[] }) =>
      Promise.resolve(sqlite.prepare(command.sql).all(...values(command.params)) as T[]),
    batch(commands) {
      sqlite.exec("BEGIN");
      try {
        for (const command of commands) {
          sqlite.prepare(command.sql).run(...values(command.params));
        }
        sqlite.exec("COMMIT");
        return Promise.resolve();
      } catch (error) {
        sqlite.exec("ROLLBACK");
        return Promise.reject(error as Error);
      }
    },
  };
}
