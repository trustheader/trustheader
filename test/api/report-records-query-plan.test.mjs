import { Miniflare } from "miniflare";
import { expect, it } from "vitest";

import {
  createApiReportRepository,
  createD1TenantReportStore,
  readDmarcReportRows,
} from "../../src/api/repository.ts";
import { routeApiV1Request } from "../../src/api/routes.ts";
import { migratedStatements } from "../support/migrated-database";

const TENANT_A = "tenant-fixture-a";
const TENANT_B = "tenant-fixture-b";
const MANY_ROWS_REPORT_ID = 101;
const EMPTY_REPORT_ID = 102;
const EXPIRED_REPORT_ID = 103;
const SIBLING_REPORT_ID = 104;
const FOREIGN_REPORT_ID = 201;
const ROW_COUNT = 1_000;

function syntheticRow(index) {
  return {
    rowId: index,
    sourceIp: `192.0.2.${1 + (index % 200)}`,
    // Non-monotonic with 4-way ties so both count DESC and id ASC tie-breaking are exercised.
    count: ((index * 37) % 250) + 1,
    disposition: "none",
    dkimEvaluated: index % 2 === 0 ? "pass" : "fail",
    spfEvaluated: index % 3 === 0 ? "pass" : "fail",
    headerFrom: "example.invalid",
  };
}

const EXPECTED_ORDER = Array.from({ length: ROW_COUNT }, (_, i) => syntheticRow(i + 1)).sort(
  (left, right) => right.count - left.count || left.rowId - right.rowId,
);

async function createFixture() {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "report-records-query-plan",
          compatibilityDate: "2026-09-01",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response('unused'); } };",
              },
            },
          },
          env: { DB: { type: "d1", id: "report-records-query-plan" } },
        },
      },
    ],
  });
  const db = await runtime.getD1Database("DB");
  await db.batch(migratedStatements().map((sql) => db.prepare(sql)));
  await seed(db);

  let queries = [];
  const instrumented = {
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) {
          params = values;
          return statement;
        },
        async all() {
          const explained = await db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .bind(...params)
            .all();
          const result = await db
            .prepare(sql)
            .bind(...params)
            .all();
          queries.push({
            sql,
            method: "all",
            plan: explained.results.map(({ detail }) => detail),
            rowsRead: result.meta.rows_read,
          });
          return result;
        },
        async first() {
          const explained = await db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .bind(...params)
            .all();
          const result = await db
            .prepare(sql)
            .bind(...params)
            .all();
          queries.push({
            sql,
            method: "first",
            plan: explained.results.map(({ detail }) => detail),
            rowsRead: result.meta.rows_read,
          });
          return result.results[0] ?? null;
        },
        run() {
          return db
            .prepare(sql)
            .bind(...params)
            .run();
        },
      };
      return statement;
    },
  };

  const dependencies = {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
    },
    accessVerification: {
      verifyToken: async () => ({ sub: "user-1", email: "user@example.invalid" }),
    },
    tenantId: TENANT_A,
    reports: createApiReportRepository(createD1TenantReportStore(instrumented)),
  };

  async function probe(run) {
    queries = [];
    const value = await run();
    return {
      value,
      queries,
      dmarcRowQueries: queries.filter(({ sql }) => /\bFROM\s+dmarc_row\b/iu.test(sql)),
    };
  }

  async function getRecords(reportId, query = "") {
    return probe(async () => {
      const response = await routeApiV1Request(
        new Request(
          `https://dashboard.example.invalid/api/v1/reports/${reportId}/records${query}`,
          {
            method: "GET",
            headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
          },
        ),
        dependencies,
      );
      return { status: response.status, body: await response.json() };
    });
  }

  return {
    db,
    instrumented,
    probe,
    getRecords,
    dispose: () => runtime.dispose(),
  };
}

async function seed(db) {
  await db.batch([
    db.prepare(`INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('${TENANT_A}', 'Synthetic A', '2026-01-01T00:00:00.000Z'),
      ('${TENANT_B}', 'Synthetic B', '2026-01-01T00:00:00.000Z')`),
    db.prepare(`INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count
    ) VALUES
      (${MANY_ROWS_REPORT_ID}, '${TENANT_A}', 'dmarc-aggregate', 'reporter@example.invalid', 'many-rows',
       'example.invalid', 1704067200, 1704153600, 'synthetic/many-rows', 'rfc9990',
       '2026-06-01T00:00:00.000Z', ${ROW_COUNT}),
      (${EMPTY_REPORT_ID}, '${TENANT_A}', 'dmarc-aggregate', 'reporter@example.invalid', 'empty-report',
       'example.invalid', 1704067200, 1704153600, 'synthetic/empty-report', 'rfc9990',
       '2026-06-01T00:00:00.000Z', 0),
      (${EXPIRED_REPORT_ID}, '${TENANT_A}', 'dmarc-aggregate', 'reporter@example.invalid', 'expired-report',
       'example.invalid', 1704067200, 1704153600, 'synthetic/expired-report', 'rfc9990',
       '2026-06-01T00:00:00.000Z', 50),
      (${SIBLING_REPORT_ID}, '${TENANT_A}', 'dmarc-aggregate', 'reporter@example.invalid', 'sibling-report',
       'example.invalid', 1704067200, 1704153600, 'synthetic/sibling-report', 'rfc9990',
       '2026-06-01T00:00:00.000Z', 10),
      (${FOREIGN_REPORT_ID}, '${TENANT_B}', 'dmarc-aggregate', 'reporter@example.invalid', 'foreign-report',
       'example.invalid', 1704067200, 1704153600, 'synthetic/foreign-report', 'rfc9990',
       '2026-06-01T00:00:00.000Z', 10)`),
    db
      .prepare(`WITH RECURSIVE seq(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?
      )
      INSERT INTO dmarc_row (
        id, tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from
      )
      SELECT n, '${TENANT_A}', ${MANY_ROWS_REPORT_ID}, '192.0.2.' || (1 + (n % 200)),
             ((n * 37) % 250) + 1, 'none',
             CASE WHEN n % 2 = 0 THEN 'pass' ELSE 'fail' END,
             CASE WHEN n % 3 = 0 THEN 'pass' ELSE 'fail' END,
             'example.invalid'
      FROM seq`)
      .bind(ROW_COUNT),
    db.prepare(`WITH RECURSIVE seq(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10
      )
      INSERT INTO dmarc_row (
        id, tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from
      )
      SELECT ${ROW_COUNT} + n, '${TENANT_A}', ${SIBLING_REPORT_ID}, '192.0.2.210',
             999, 'none', 'pass', 'pass', 'example.invalid'
      FROM seq`),
    db.prepare(`WITH RECURSIVE seq(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10
      )
      INSERT INTO dmarc_row (
        id, tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from
      )
      SELECT ${ROW_COUNT} + 100 + n, '${TENANT_B}', ${FOREIGN_REPORT_ID}, '192.0.2.220',
             999, 'none', 'pass', 'pass', 'example.invalid'
      FROM seq`),
  ]);
}

it("pages aggregate report records via the ordering index without a temporary B-tree and bounds rows read", async () => {
  const fixture = await createFixture();
  try {
    const firstPage = await fixture.getRecords(MANY_ROWS_REPORT_ID, "?limit=25&offset=0");
    expect(firstPage.value.status).toBe(200);
    expect(firstPage.value.body.data).toEqual({
      availability: "available",
      rows: EXPECTED_ORDER.slice(0, 25),
      nextOffset: 25,
    });
    expect(firstPage.dmarcRowQueries).toHaveLength(1);
    const [firstQuery] = firstPage.dmarcRowQueries;

    const secondPage = await fixture.getRecords(MANY_ROWS_REPORT_ID, "?limit=25&offset=25");
    expect(secondPage.value.status).toBe(200);
    expect(secondPage.value.body.data).toEqual({
      availability: "available",
      rows: EXPECTED_ORDER.slice(25, 50),
      nextOffset: 50,
    });
    expect(secondPage.dmarcRowQueries).toHaveLength(1);
    const [secondQuery] = secondPage.dmarcRowQueries;

    const mcpPage = await fixture.probe(() =>
      readDmarcReportRows(fixture.instrumented, TENANT_A, MANY_ROWS_REPORT_ID, 25, 0),
    );
    expect(mcpPage.value).toEqual(EXPECTED_ORDER.slice(0, 25));
    expect(mcpPage.dmarcRowQueries).toHaveLength(1);
    const [mcpQuery] = mcpPage.dmarcRowQueries;

    process.stdout.write(
      `${JSON.stringify({
        measurement: "report-records-paging",
        rowCount: ROW_COUNT,
        firstPage: { rowsRead: firstQuery.rowsRead, plan: firstQuery.plan },
        secondPage: { rowsRead: secondQuery.rowsRead, plan: secondQuery.plan },
        mcpPage: { rowsRead: mcpQuery.rowsRead, plan: mcpQuery.plan },
      })}\n`,
    );

    for (const [label, query] of [
      ["API first page", firstQuery],
      ["API second page", secondQuery],
      ["MCP first page", mcpQuery],
    ]) {
      const planText = query.plan.join("\n");
      expect(planText, `${label} should seek using the ordering index`).toMatch(
        /\bSEARCH dmarc_row USING INDEX dmarc_row_by_tenant_report_count \(tenant_id=\? AND report_id=\?\)/u,
      );
      expect(planText, `${label} must not build a temporary B-tree`).not.toContain("TEMP B-TREE");
    }

    expect(
      firstQuery.rowsRead,
      "first page of 25 rows should not read the entire 1000-row report",
    ).toBeLessThanOrEqual(100);
    expect(
      secondQuery.rowsRead,
      "second page of 25 rows should read only the prefix through offset + limit",
    ).toBeLessThanOrEqual(150);
    expect(
      mcpQuery.rowsRead,
      "MCP report detail page should not read the entire 1000-row report",
    ).toBeLessThanOrEqual(100);
  } finally {
    await fixture.dispose();
  }
}, 30_000);

it("uses an unsorted existence probe past the last page and preserves availability semantics", async () => {
  const fixture = await createFixture();
  try {
    const pastEnd = await fixture.getRecords(MANY_ROWS_REPORT_ID, `?limit=25&offset=${ROW_COUNT}`);
    expect(pastEnd.value.status).toBe(200);
    expect(pastEnd.value.body.data).toEqual({
      availability: "available",
      rows: [],
      nextOffset: null,
    });
    expect(pastEnd.dmarcRowQueries).toHaveLength(2);
    const [pastEndPageQuery, pastEndExistsQuery] = pastEnd.dmarcRowQueries;

    const expiredPastEnd = await fixture.getRecords(EXPIRED_REPORT_ID, "?limit=25&offset=25");
    expect(expiredPastEnd.value.status).toBe(200);
    expect(expiredPastEnd.value.body.data).toEqual({
      availability: "retention-expired",
      rows: [],
      nextOffset: null,
    });
    expect(expiredPastEnd.dmarcRowQueries).toHaveLength(2);
    const [, expiredExistsQuery] = expiredPastEnd.dmarcRowQueries;

    const expiredStart = await fixture.getRecords(EXPIRED_REPORT_ID, "?limit=25&offset=0");
    expect(expiredStart.value.status).toBe(200);
    expect(expiredStart.value.body.data).toEqual({
      availability: "retention-expired",
      rows: [],
      nextOffset: null,
    });
    expect(expiredStart.dmarcRowQueries).toHaveLength(1);

    const emptyPastEnd = await fixture.getRecords(EMPTY_REPORT_ID, "?limit=25&offset=25");
    expect(emptyPastEnd.value.status).toBe(200);
    expect(emptyPastEnd.value.body.data).toEqual({
      availability: "available",
      rows: [],
      nextOffset: null,
    });
    expect(emptyPastEnd.dmarcRowQueries).toHaveLength(1);

    const foreign = await fixture.getRecords(FOREIGN_REPORT_ID, "?limit=25&offset=0");
    expect(foreign.value.status).toBe(404);
    expect(foreign.dmarcRowQueries).toHaveLength(0);

    process.stdout.write(
      `${JSON.stringify({
        measurement: "report-records-past-end",
        pastEndPage: { rowsRead: pastEndPageQuery.rowsRead, plan: pastEndPageQuery.plan },
        pastEndExists: { rowsRead: pastEndExistsQuery.rowsRead, plan: pastEndExistsQuery.plan },
        expiredExists: { rowsRead: expiredExistsQuery.rowsRead, plan: expiredExistsQuery.plan },
      })}\n`,
    );

    expect(pastEndPageQuery.plan.join("\n")).not.toContain("TEMP B-TREE");
    for (const [label, query] of [
      ["available past-end existence probe", pastEndExistsQuery],
      ["retention-expired past-end existence probe", expiredExistsQuery],
    ]) {
      const planText = query.plan.join("\n");
      expect(query.sql, `${label} must not sort rows`).not.toMatch(/\bORDER BY\b/iu);
      expect(planText, `${label} must not build a temporary B-tree`).not.toContain("TEMP B-TREE");
      expect(planText, `${label} should use a covering index`).toContain("COVERING INDEX");
      expect(query.rowsRead, `${label} should read at most one entry`).toBeLessThanOrEqual(2);
    }
  } finally {
    await fixture.dispose();
  }
}, 30_000);
