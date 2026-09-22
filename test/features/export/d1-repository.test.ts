import { describe, expect, it } from "vitest";

import type { ExportQuery, ExportRow } from "../../../src/api/export";
import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1ExportRepository } from "../../../src/features/export/d1-repository";

interface QueryCapture {
  readonly sql: string;
  values: unknown[];
}

const reportRow = {
  id: 3,
  tenant_id: "tenant-a",
  report_type: "dmarc-aggregate",
  reporter_org: "Example reporter",
  reporter_email: "reports@example.invalid",
  external_report_id: "report-3",
  policy_domain: "example.invalid",
  period_start: 1_787_011_200,
  period_end: 1_787_097_600,
  r2_key: "tenant-a/reports/3",
  schema_generation: "rfc9990",
  received_at: "2026-08-18T03:00:00.000Z",
  record_count: 4,
} as const;

const sourceRow = {
  tenant_id: "tenant-a",
  ip: "192.0.2.3",
  ptr: "mail.example.invalid",
  fcrdns_ok: 1,
  asn: 64_496,
  as_org: "Example Network",
  provider_key: null,
  classification: "known",
  first_seen: "2026-08-17T00:00:00.000Z",
  last_seen: "2026-08-18T03:00:00.000Z",
} as const;

const findingRow = {
  tenant_id: "tenant-a",
  assessment_run_id: 9,
  check_id: "dmarc-policy",
  status: "fail",
  severity: "critical",
  observed: "none",
  expected: "reject",
  detail: null,
  assessment_started_at: "2026-08-18T03:00:00.000Z",
  export_cursor: 31,
} as const;

function database(
  pages: readonly (readonly unknown[])[],
  captures: QueryCapture[],
): TenantDatabase {
  let pageIndex = 0;
  return {
    prepare(sql) {
      const capture: QueryCapture = { sql, values: [] };
      captures.push(capture);
      const statement = {
        bind(...values: unknown[]) {
          capture.values = values;
          return statement;
        },
        first(): Promise<unknown> {
          return Promise.resolve(null);
        },
        all(): Promise<{ results: unknown[] }> {
          const page = pages[pageIndex] ?? [];
          pageIndex += 1;
          return Promise.resolve({ results: [...page] });
        },
        run(): Promise<unknown> {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

async function collect(rows: AsyncIterable<ExportRow>): Promise<ExportRow[]> {
  const collected: ExportRow[] = [];
  for await (const row of rows) collected.push(row);
  return collected;
}

function query(overrides: Partial<ExportQuery> = {}): ExportQuery {
  return {
    resource: "reports",
    format: "json",
    limit: 100,
    ...overrides,
  };
}

describe("D1 export repository", () => {
  it("does not query D1 until the consumer pulls the first row", async () => {
    const captures: QueryCapture[] = [];
    const repository = createD1ExportRepository(database([[reportRow]], captures), {
      pageSize: 10,
    });

    const rows = await repository.streamExportRows("tenant-a", query());
    const iterator = rows[Symbol.asyncIterator]();
    expect(captures).toHaveLength(0);

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { id: 3, policy_domain: "example.invalid" },
    });
    expect(captures).toHaveLength(1);
    await iterator.return?.();
  });

  it("exports stored TLS-RPT reports with their RFC 8460 schema generation", async () => {
    const captures: QueryCapture[] = [];
    const tlsReport = {
      ...reportRow,
      report_type: "tlsrpt",
      schema_generation: "rfc8460",
    } as const;
    const repository = createD1ExportRepository(database([[tlsReport]], captures), {
      pageSize: 10,
    });

    const rows = await repository.streamExportRows("tenant-a", query());

    await expect(collect(rows)).resolves.toEqual([
      expect.objectContaining({
        report_type: "tlsrpt",
        schema_generation: "rfc8460",
      }),
    ]);
  });

  it("exports stored failure reports with their RFC 9991 schema generation", async () => {
    const captures: QueryCapture[] = [];
    const failureReport = {
      ...reportRow,
      report_type: "dmarc-failure",
      schema_generation: "rfc9991",
    } as const;
    const repository = createD1ExportRepository(database([[failureReport]], captures), {
      pageSize: 10,
    });

    const rows = await repository.streamExportRows("tenant-a", query());

    await expect(collect(rows)).resolves.toEqual([
      expect.objectContaining({
        report_type: "dmarc-failure",
        schema_generation: "rfc9991",
      }),
    ]);
  });

  it("pages reports with a stable keyset, tenant first, and no tenant field in output", async () => {
    const captures: QueryCapture[] = [];
    const secondReport = {
      ...reportRow,
      id: 2,
      external_report_id: "report-2",
      received_at: "2026-08-18T02:00:00.000Z",
    };
    const thirdReport = {
      ...reportRow,
      id: 1,
      external_report_id: "report-1",
      received_at: "2026-08-18T01:00:00.000Z",
    };
    const repository = createD1ExportRepository(
      database([[reportRow, secondReport], [thirdReport]], captures),
      { pageSize: 2 },
    );

    const rows = await repository.streamExportRows(
      "tenant-a",
      query({
        policyDomain: "example.invalid",
        from: "2026-08-17",
        to: "2026-08-18",
        limit: 3,
      }),
    );

    const collected = await collect(rows);
    expect(collected).toHaveLength(3);
    expect(collected.every((row) => !("tenant_id" in row))).toBe(true);
    expect(captures).toHaveLength(2);
    expect(captures[0]?.values).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-17T00:00:00.000Z",
      "2026-08-19T00:00:00.000Z",
      2,
    ]);
    expect(captures[1]?.values).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-17T00:00:00.000Z",
      "2026-08-19T00:00:00.000Z",
      "2026-08-18T02:00:00.000Z",
      "2026-08-18T02:00:00.000Z",
      2,
      1,
    ]);
    expect(captures[1]?.sql).toContain("r.received_at < ?");
    expect(captures[1]?.sql).toContain("r.id < ?");
  });

  it("binds a mixed timestamp and date range through the end of the UTC day", async () => {
    const captures: QueryCapture[] = [];
    const repository = createD1ExportRepository(database([[reportRow]], captures), {
      pageSize: 10,
    });
    const rows = await repository.streamExportRows(
      "tenant-a",
      query({
        from: "2026-08-18T12:00:00Z",
        to: "2026-08-18",
      }),
    );

    await expect(collect(rows)).resolves.toHaveLength(1);
    expect(captures[0]?.sql).toContain("r.received_at < ?");
    expect(captures[0]?.values).toEqual([
      "tenant-a",
      "2026-08-18T12:00:00.000Z",
      "2026-08-19T00:00:00.000Z",
      10,
    ]);
  });

  it("filters sources through tenant-scoped report observations", async () => {
    const captures: QueryCapture[] = [];
    const repository = createD1ExportRepository(database([[sourceRow]], captures), {
      pageSize: 25,
    });
    const rows = await repository.streamExportRows(
      "tenant-a",
      query({
        resource: "sources",
        policyDomain: "example.invalid",
        from: "2026-08-17T12:00:00Z",
        to: "2026-08-18T12:00:00Z",
      }),
    );

    await expect(collect(rows)).resolves.toEqual([
      {
        ip: sourceRow.ip,
        ptr: sourceRow.ptr,
        fcrdns_ok: sourceRow.fcrdns_ok,
        asn: sourceRow.asn,
        as_org: sourceRow.as_org,
        provider_key: sourceRow.provider_key,
        classification: sourceRow.classification,
        first_seen: sourceRow.first_seen,
        last_seen: sourceRow.last_seen,
      },
    ]);
    expect(captures[0]?.sql).toContain("EXISTS");
    expect(captures[0]?.sql).toContain("d.source_ip = s.ip");
    expect(captures[0]?.values).toEqual([
      "tenant-a",
      "tenant-a",
      "example.invalid",
      "2026-08-17T12:00:00.000Z",
      "2026-08-18T12:00:00.000Z",
      25,
    ]);
  });

  it("joins findings to assessment runs for domain and time filters", async () => {
    const captures: QueryCapture[] = [];
    const repository = createD1ExportRepository(database([[findingRow]], captures), {
      pageSize: 20,
    });
    const rows = await repository.streamExportRows(
      "tenant-a",
      query({
        resource: "findings",
        policyDomain: "example.invalid",
        status: "fail",
        severity: "critical",
      }),
    );

    await expect(collect(rows)).resolves.toEqual([
      {
        assessment_run_id: findingRow.assessment_run_id,
        check_id: findingRow.check_id,
        status: findingRow.status,
        severity: findingRow.severity,
        observed: findingRow.observed,
        expected: findingRow.expected,
        detail: findingRow.detail,
      },
    ]);
    expect(captures[0]?.sql).toContain("a.tenant_id = f.tenant_id AND a.id = f.assessment_run_id");
    expect(captures[0]?.values).toEqual(["tenant-a", "example.invalid", "fail", "critical", 20]);
  });

  it("continues findings within one run before moving to an older run", async () => {
    const captures: QueryCapture[] = [];
    const secondFinding = {
      ...findingRow,
      check_id: "spf-policy",
      export_cursor: 32,
    };
    const olderFinding = {
      ...findingRow,
      assessment_run_id: 8,
      check_id: "dkim-policy",
      assessment_started_at: "2026-08-18T02:00:00.000Z",
      export_cursor: 1,
    };
    const repository = createD1ExportRepository(
      database([[findingRow, secondFinding], [olderFinding]], captures),
      { pageSize: 2 },
    );
    const rows = await repository.streamExportRows(
      "tenant-a",
      query({ resource: "findings", limit: 3 }),
    );

    await expect(collect(rows)).resolves.toHaveLength(3);
    expect(captures).toHaveLength(2);
    expect(captures[1]?.sql).toContain("f.rowid > ?");
    expect(captures[1]?.values).toEqual([
      "tenant-a",
      "2026-08-18T03:00:00.000Z",
      "2026-08-18T03:00:00.000Z",
      9,
      "2026-08-18T03:00:00.000Z",
      9,
      32,
      1,
    ]);
  });

  it("fails closed when D1 returns a row from another tenant", async () => {
    const repository = createD1ExportRepository(
      database([[{ ...reportRow, tenant_id: "tenant-b" }]], []),
    );
    const rows = await repository.streamExportRows("tenant-a", query());

    await expect(collect(rows)).rejects.toThrow("Export query crossed its tenant boundary");
  });

  it("validates repository limits and page configuration before querying", async () => {
    const captures: QueryCapture[] = [];
    const repository = createD1ExportRepository(database([], captures));

    await expect(repository.streamExportRows(" ", query())).rejects.toThrow("tenantId is required");
    await expect(
      repository.streamExportRows("tenant-a", query({ limit: 100_001 })),
    ).rejects.toThrow("Export query or limit is invalid");
    expect(() => createD1ExportRepository(database([], captures), { pageSize: 0 })).toThrow(
      "Export page size is invalid",
    );
    expect(captures).toHaveLength(0);
  });
});
