import { describe, expect, it, vi } from "vitest";

import { createD1MonitoredDomainStore } from "../../src/data/domains";

describe("D1 monitored-domain store", () => {
  it("updates monitored settings and nullable sending intent with the tenant bound first", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          statements.push(statement);
          return statement;
        },
      };
      return statement;
    });
    const batch = vi.fn((items: readonly unknown[]) => {
      void items;
      return Promise.resolve([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]);
    });
    const store = createD1MonitoredDomainStore({ prepare, batch } as never);

    await expect(
      store.update("tenant-a", "example.invalid", "per-zone", 0, null, "2026-08-23T12:00:00.000Z"),
    ).resolves.toBe(true);

    const monitoredUpdate = statements.find((item) => item.sql.includes("UPDATE monitored_domain"));
    const sql = monitoredUpdate?.sql ?? "";
    expect(sql).toContain("UPDATE monitored_domain");
    expect(sql).toContain("ingest_mode = ?2");
    expect(sql).toContain("is_active = ?3");
    expect(sql).toContain("intentionally_non_sending = ?4");
    expect(sql).toContain("WHEN is_active = 0 AND ?3 = 1 THEN ?6");
    expect(sql).toContain("WHERE tenant_id = ?1 AND domain = ?5");
    expect(sql).not.toContain("report_token");
    expect(monitoredUpdate?.values).toEqual([
      "tenant-a",
      "per-zone",
      0,
      null,
      "example.invalid",
      "2026-08-23T12:00:00.000Z",
    ]);
    expect(batch).toHaveBeenCalledOnce();
    expect(batch.mock.calls[0]?.[0]).toHaveLength(3);
  });

  it("atomically provisions disabled domain and registered alert rules", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          statements.push(statement);
          return statement;
        },
      };
      return statement;
    });
    const batch = vi.fn((items: readonly unknown[]) => {
      void items;
      return Promise.resolve([]);
    });
    const store = createD1MonitoredDomainStore({ prepare, batch } as never);

    await store.insert(
      "tenant-a",
      "example.invalid",
      "central",
      "a".repeat(48),
      "2026-08-23T12:00:00.000Z",
    );

    expect(batch).toHaveBeenCalledOnce();
    expect(batch.mock.calls[0]?.[0]).toHaveLength(17);
    const domainInsert = statements.find((item) =>
      item.sql.includes("INSERT INTO monitored_domain"),
    );
    expect(domainInsert?.sql).toContain("report_expectation_started_at");
    expect(domainInsert?.values).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-23T12:00:00.000Z",
      "2026-08-23T12:00:00.000Z",
      "central",
      "a".repeat(48),
    ]);
    const ruleInserts = statements.filter((item) => item.sql.includes("INSERT INTO alert_rule"));
    const ruleInsert = ruleInserts.find((item) => item.sql.includes("'no-report'"));
    expect(ruleInsert?.values[0]).toBe("tenant-a");
    expect(ruleInsert?.values[1]).toBe("example.invalid");
    expect(JSON.parse(String(ruleInsert?.values[2]))).toMatchObject({
      delivery: "digest",
      scope: ["example.invalid"],
      channelIds: [],
      parameters: { severity: "warn", expectedReportIntervalSeconds: 86_400 },
    });
    expect(ruleInsert?.sql).toContain("SELECT ?1, 'no-report', ?2, ?3, 0");
    const pipelineRuleInsert = ruleInserts.find((item) =>
      item.sql.includes("'ingest-pipeline-quiet'"),
    );
    expect(pipelineRuleInsert?.values[0]).toBe("tenant-a");
    expect(JSON.parse(String(pipelineRuleInsert?.values[1]))).toMatchObject({
      delivery: "immediate",
      scope: "all",
      channelIds: [],
      parameters: { severity: "critical" },
    });
    expect(pipelineRuleInsert?.sql).toContain("SELECT ?1, 'ingest-pipeline-quiet', NULL, ?2, 0");
    for (const ruleType of [
      "lookalike",
      "bimi-expiry",
      "registration-change",
      "dependency-failure",
      "lockdown-drift",
    ]) {
      const wave24RuleInsert = ruleInserts.find((item) => item.values[1] === ruleType);
      expect(wave24RuleInsert?.values).toEqual([
        "tenant-a",
        ruleType,
        "example.invalid",
        expect.any(String),
        "2026-08-23T12:00:00.000Z",
      ]);
      expect(wave24RuleInsert?.sql).toContain("SELECT ?1, ?2, ?3, ?4, 0, ?5, ?5");
      expect(JSON.parse(String(wave24RuleInsert?.values[3]))).toMatchObject({
        delivery: "digest",
        scope: ["example.invalid"],
        channelIds: [],
        parameters: { severity: "warn" },
      });
    }
    for (const ruleType of ["dkim-selector-health", "mx-tls-expiry", "spf-budget-exhausted"]) {
      const inserted = ruleInserts.find((item) => item.values[1] === ruleType);
      expect(inserted?.values[2]).toBe("example.invalid");
      expect(JSON.parse(String(inserted?.values[3]))).toMatchObject({
        scope: ["example.invalid"],
        channelIds: [],
        delivery: "immediate",
      });
    }
    for (const ruleType of [
      "reply-to-mismatch",
      "inbound-spoof-observed",
      "correspondent-posture-regression",
      "lookalike-correspondent-observed",
      "first-contact-surge",
    ]) {
      const inboundRuleInsert = ruleInserts.find((item) => item.values[1] === ruleType);
      const domainScoped = ruleType === "inbound-spoof-observed";
      expect(inboundRuleInsert?.values).toEqual([
        "tenant-a",
        ruleType,
        domainScoped ? "example.invalid" : null,
        expect.any(String),
        "2026-08-23T12:00:00.000Z",
      ]);
      expect(JSON.parse(String(inboundRuleInsert?.values[3]))).toMatchObject({
        scope: domainScoped ? ["example.invalid"] : "all",
        channelIds: [],
      });
    }
  });

  it("returns false when no monitored domain matches the tenant and domain", async () => {
    const statement = {
      bind: vi.fn(() => statement),
    };
    const prepare = vi.fn((sql: string) => {
      void sql;
      return statement;
    });
    const batch = vi.fn((items: readonly unknown[]) => {
      void items;
      return Promise.resolve([
        { meta: { changes: 0 } },
        { meta: { changes: 0 } },
        { meta: { changes: 0 } },
      ]);
    });
    const store = createD1MonitoredDomainStore({ prepare, batch } as never);

    await expect(store.update("tenant-b", "absent.invalid", "central", 1, 0)).resolves.toBe(false);
  });

  it("classifies expired parsed detail separately from never-received evidence", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          statements.push(statement);
          return statement;
        },
        first: vi.fn(() =>
          Promise.resolve({
            message_count: 0,
            report_count: 2,
            positive_record_report_count: 2,
            detail_row_count: 0,
            authentically_included_messages: 0,
            operator_included_messages: 0,
            unassessed_messages: 0,
          }),
        ),
      };
      return statement;
    });
    const store = createD1MonitoredDomainStore({ prepare } as never);

    await expect(store.reportEvidence?.("tenant-a", "example.invalid")).resolves.toEqual({
      observedMessageCount: 0,
      evidenceAvailability: "retention-expired",
      inclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
      },
    });

    expect(statements[0]?.values).toEqual(["tenant-a", "example.invalid"]);
    expect(statements[0]?.sql).toContain("dmarc_row.tenant_id = report.tenant_id");
    expect(statements[0]?.sql).toContain("report.tenant_id = ?");
  });
});
