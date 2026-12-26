import { describe, expect, it, vi } from "vitest";

import { createArchivedReportProcessor } from "../../src/storage/report-processor";
import type { ReportDatabase, SqlCommand } from "../../src/storage/report-writer";
import type { TriageDatabase } from "../../src/storage/triage";

describe("report authenticity processor integration", () => {
  it("excludes a forged matching MAIL FROM without verified ARC evidence", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const analyticsPoints: unknown[] = [];
    const processor = processorWithoutActivity(batch, {
      writeDataPoint(point): void {
        analyticsPoints.push(point);
      },
    });

    await processor.process(message(), 1);

    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = commands.find((command) => command.sql.includes("INSERT INTO report ("));
    expect(reportInsert?.params.slice(20, 23)).toEqual([null, null, null]);
    expect(reportInsert?.params.at(-1)).toBe("exclude");
    expect(analyticsPoints).toEqual([]);
  });

  it.each([undefined, "smtp"] as const)(
    "does not trust a forged operator envelope sentinel when ingestOrigin is %s",
    async (ingestOrigin) => {
      const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
        Promise.resolve(),
      );
      const processor = processorWithoutActivity(batch);

      await processor.process(
        {
          ...message(),
          envelopeFrom: "operator-upload@invalid",
          ...(ingestOrigin === undefined ? {} : { ingestOrigin }),
        },
        1,
      );

      const commands = batch.mock.calls[0]?.[0] ?? [];
      const reportInsert = commands.find((command) => command.sql.includes("INSERT INTO report"));
      expect(reportInsert?.params.slice(-7, -4)).toEqual([null, null, null]);
      expect(reportInsert?.params.at(-1)).toBe("exclude");
    },
  );

  it("uses trusted ingestOrigin for operator-upload provenance", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const processor = processorWithoutActivity(batch);

    await processor.process(
      {
        ...message(),
        ingestOrigin: "operator-upload",
        envelopeFrom: "forged-sender@example.invalid",
      },
      1,
    );

    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = commands.find((command) => command.sql.includes("INSERT INTO report"));
    expect(reportInsert?.params.slice(-7)).toEqual([
      "operator-upload",
      "2026-08-20T00:00:00.000Z",
      null,
      50,
      1,
      0,
      "include",
    ]);
  });

  it("atomically claims a pending include before concurrent deliveries can write it", async () => {
    const replay = replayReportDatabase([replayPoint("192.0.2.1", 100)]);
    const analyticsPoints: unknown[] = [];
    const processor = createArchivedReportProcessor({
      archive: archiveWith(aggregateXml()),
      reports: replay.database,
      triage: triageDatabase(),
      analytics: {
        writeDataPoint(point): void {
          analyticsPoints.push(point);
        },
      },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      now: () => new Date("2026-08-20T00:01:00.000Z"),
    });

    await Promise.all([processor.process(message(), 1), processor.process(message(), 2)]);

    expect(analyticsPoints).toHaveLength(1);
    expect(analyticsPoints[0]).toMatchObject({
      blobs: [
        "dmarc-aggregate",
        "example.invalid",
        "192.0.2.1",
        "reject",
        "pass",
        "fail",
        "Synthetic Reporter",
        "",
      ],
      doubles: [100],
    });
    expect(replay.snapshot()).toMatchObject({
      state: "completed",
      failureDetail: null,
      claimCount: 1,
    });
  });

  it("stops before later Analytics writes after observing claim cancellation", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.1", 60),
      replayPoint("192.0.2.2", 40),
    ]);
    let attempts = 0;
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint(): void {
        attempts += 1;
        replay.cancel();
      },
    });

    await expect(processor.process(message(), 1)).rejects.toThrow("claim was lost or cancelled");
    expect(attempts).toBe(1);
    expect(replay.snapshot()).toMatchObject({
      state: "failed",
      claimToken: null,
    });
  });

  it("rearms an unexpected replay failure before the first Analytics write", async () => {
    const replay = replayReportDatabase([replayPoint("192.0.2.1", 100)], {
      activeReadFailureAt: 1,
    });
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow(
      "synthetic active-claim read failure",
    );
    expect(replay.snapshot()).toMatchObject({
      state: "pending",
      claimToken: null,
      claimCount: 1,
    });

    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: "completed",
      claimToken: null,
      claimCount: 2,
    });
  });

  it("terminally fails after a partial append when a later D1 read fails", async () => {
    const replay = replayReportDatabase(
      [replayPoint("192.0.2.1", 60), replayPoint("192.0.2.2", 40)],
      { activeReadFailureAt: 2 },
    );
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow(
      "synthetic active-claim read failure",
    );
    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: "failed",
      claimToken: null,
      claimCount: 1,
    });
    expect(replay.snapshot().failureDetail).toContain("stopped to prevent duplicate points");
  });

  it("terminally fails after all appends when the completion write fails", async () => {
    const replay = replayReportDatabase([replayPoint("192.0.2.1", 100)], {
      finishFailures: 1,
    });
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow("synthetic finish failure");
    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: "failed",
      claimToken: null,
      claimCount: 1,
    });
  });

  it("terminally fails a partial replay without rewriting successful points", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.1", 60),
      replayPoint("192.0.2.2", 40),
    ]);
    let attempts = 0;
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint(): void {
        attempts += 1;
        if (attempts === 2) throw new Error("synthetic analytics failure");
      },
    });

    await processor.process(message(), 1);
    await processor.process(message(), 2);

    expect(attempts).toBe(2);
    expect(replay.snapshot()).toMatchObject({
      state: "failed",
      claimCount: 1,
    });
    expect(replay.snapshot().failureDetail).toContain("1 failed");
  });

  it("terminally fails an overflow replay without rewriting the admitted point", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.1", 60),
      replayPoint("192.0.2.2", 40),
    ]);
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, { writeDataPoint }, 1);

    await processor.process(message(), 1);
    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: "failed",
      claimCount: 1,
    });
    expect(replay.snapshot().failureDetail).toContain("1 exceeded the per-message limit");
  });

  it("records unavailable provenance when no ARC verifier is configured", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const processor = processorWithoutActivity(batch);

    await processor.process(message(), 1);

    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = commands.find((command) => command.sql.includes("INSERT INTO report"));
    expect(reportInsert?.params.slice(-7, -4)).toEqual([null, null, null]);
    expect(reportInsert?.params.at(-1)).toBe("exclude");
  });

  it("does not invent a mechanism pass from platform admission", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const processor = processorWithoutActivity(batch);

    await processor.process(message(), 1);

    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = commands.find((command) => command.sql.includes("INSERT INTO report ("));
    expect(reportInsert?.params[16]).toBeNull();
    expect(reportInsert?.params[17]).toBeNull();
    expect(reportInsert?.params.slice(20, 23)).toEqual([null, null, null]);

    const receiptReason = commands.find((command) =>
      command.sql.includes("INSERT INTO report_authenticity_reason"),
    );
    expect(receiptReason?.params.slice(2, 5)).toEqual([
      0,
      "email-routing-receipt-unavailable",
      "unknown",
    ]);
  });

  it("emits source enrichment and spoof observations when an authenticity replay completes", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.1", 100, {
        dkim_evaluated: "fail",
        spf_evaluated: "fail",
        envelope_to: "recipient@dest.example.invalid",
      }),
    ]);
    const order: string[] = [];
    const enrichSource = vi.fn(async () => {
      order.push("enrichSource");
    });
    const observeSpoof = vi.fn(async () => {
      order.push("observeSpoof");
    });
    const processor = createArchivedReportProcessor({
      archive: archiveWith(aggregateXml()),
      reports: replay.database,
      triage: triageDatabase(),
      analytics: { writeDataPoint: () => undefined },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      now: () => new Date("2026-08-20T00:01:00.000Z"),
      enrichSource,
      observeSpoof,
    });

    await processor.process(message(), 1);

    expect(replay.snapshot()).toMatchObject({ state: "completed" });
    expect(order).toEqual(["enrichSource", "observeSpoof"]);
    expect(enrichSource).toHaveBeenCalledOnce();
    expect(enrichSource).toHaveBeenCalledWith({
      tenantId: "default",
      ip: "192.0.2.1",
      observedAt: "2026-08-20T00:00:00.000Z",
    });
    expect(observeSpoof).toHaveBeenCalledOnce();
    expect(observeSpoof).toHaveBeenCalledWith([
      expect.objectContaining({
        tenantId: "default",
        observationKey: "41:0",
        reportId: 41,
        sourceIp: "192.0.2.1",
        observedAt: "2026-08-20T00:00:00.000Z",
        volume: 100,
        verdict: "dkim-fail-spf-fail",
        policyDomain: "example.invalid",
        recipientDomain: "dest.example.invalid",
        reporterOrg: "Synthetic Reporter",
      }),
    ]);
  });

  it("derives replay enrichment and spoof observations from stored report rows rather than the arriving duplicate", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.10", 15, {
        reporter_org: "Canonical Stored Reporter",
        received_at: "2026-08-19T12:00:00.000Z",
        dkim_evaluated: "fail",
        spf_evaluated: "fail",
        envelope_to: "recipient@stored.example.invalid",
      }),
    ]);
    const enrichSource = vi.fn(async () => undefined);
    const observeSpoof = vi.fn(async () => undefined);
    const differentDuplicateXml = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>Different Duplicate Reporter</org_name>
    <email>reports@receiver.example.invalid</email>
    <report_id>authenticity-report</report_id>
    <date_range><begin>1776556800</begin><end>1776643200</end></date_range>
  </report_metadata>
  <policy_published><domain>example.invalid</domain><p>reject</p></policy_published>
  <record>
    <row>
      <source_ip>198.51.100.99</source_ip><count>9999</count>
      <policy_evaluated><disposition>none</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers>
      <envelope_to>other@duplicate.example.invalid</envelope_to>
      <header_from>example.invalid</header_from>
    </identifiers>
    <auth_results/>
  </record>
</feedback>`;
    const processor = createArchivedReportProcessor({
      archive: archiveWith(differentDuplicateXml),
      reports: replay.database,
      triage: triageDatabase(),
      analytics: { writeDataPoint: () => undefined },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      now: () => new Date("2026-08-20T09:05:00.000Z"),
      enrichSource,
      observeSpoof,
    });

    await processor.process(
      {
        ...message(),
        r2Key: "raw/dmarc-aggregate/2026-08-20/duplicate-copy.xml",
        receivedAt: "2026-08-20T09:00:00.000Z",
      },
      1,
    );

    expect(replay.snapshot()).toMatchObject({ state: "completed" });
    expect(enrichSource).toHaveBeenCalledOnce();
    expect(enrichSource).toHaveBeenCalledWith({
      tenantId: "default",
      ip: "192.0.2.10",
      observedAt: "2026-08-19T12:00:00.000Z",
    });
    expect(observeSpoof).toHaveBeenCalledOnce();
    expect(observeSpoof).toHaveBeenCalledWith([
      {
        tenantId: "default",
        observationKey: "41:0",
        reportId: 41,
        sourceIp: "192.0.2.10",
        observedAt: "2026-08-19T12:00:00.000Z",
        volume: 15,
        verdict: "dkim-fail-spf-fail",
        policyDomain: "example.invalid",
        recipientDomain: "stored.example.invalid",
        reporterOrg: "Canonical Stored Reporter",
        reportPeriodStart: "2026-04-19T00:00:00.000Z",
        reportPeriodEnd: "2026-04-20T00:00:00.000Z",
      },
    ]);
  });

  it("does not emit spoof observations on replay when stored rows pass even if the duplicate attachment fails", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.1", 100, { dkim_evaluated: "pass", spf_evaluated: "fail" }),
    ]);
    const observeSpoof = vi.fn(async () => undefined);
    const failingDuplicateXml = aggregateXml().replace("<dkim>pass</dkim>", "<dkim>fail</dkim>");
    const processor = createArchivedReportProcessor({
      archive: archiveWith(failingDuplicateXml),
      reports: replay.database,
      triage: triageDatabase(),
      analytics: { writeDataPoint: () => undefined },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      now: () => new Date("2026-08-20T00:01:00.000Z"),
      observeSpoof,
    });

    await processor.process(message(), 1);

    expect(replay.snapshot()).toMatchObject({ state: "completed" });
    expect(observeSpoof).not.toHaveBeenCalled();
  });

  it("does not emit spoof observations when an authenticity replay fails or is cancelled", async () => {
    const replay = replayReportDatabase([
      replayPoint("192.0.2.1", 60, { dkim_evaluated: "fail", spf_evaluated: "fail" }),
      replayPoint("192.0.2.2", 40, { dkim_evaluated: "fail", spf_evaluated: "fail" }),
    ]);
    const observeSpoof = vi.fn(async () => undefined);
    const processor = createArchivedReportProcessor({
      archive: archiveWith(aggregateXml()),
      reports: replay.database,
      triage: triageDatabase(),
      analytics: {
        writeDataPoint(): void {
          replay.cancel();
        },
      },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      now: () => new Date("2026-08-20T00:01:00.000Z"),
      observeSpoof,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow("claim was lost or cancelled");
    expect(observeSpoof).not.toHaveBeenCalled();
  });
});

function processorWithoutActivity(
  batch: (commands: readonly SqlCommand[]) => Promise<void>,
  analytics: { writeDataPoint(point: unknown): void } = { writeDataPoint: () => undefined },
) {
  return createArchivedReportProcessor({
    archive: archiveWith(aggregateXml()),
    reports: reportDatabase(batch),
    triage: triageDatabase(),
    analytics,
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date("2026-08-20T00:01:00.000Z"),
  });
}

function reportDatabase(batch: (commands: readonly SqlCommand[]) => Promise<void>): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      if (command.sql.includes("INSERT INTO dmarc_aggregate_arrival")) {
        return Promise.resolve({
          tenant_id: command.params[0],
          r2_key: command.params[1],
          policy_domain: command.params[2],
          received_at: command.params[3],
          parsed_at: command.params[4],
        } as T);
      }
      return Promise.resolve(
        (command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null) as T | null,
      );
    },
    all: () => Promise.resolve([]),
    batch,
  };
}

function duplicateReplayProcessor(
  reports: ReportDatabase,
  analytics: { writeDataPoint(point: unknown): void },
  budget = 250,
) {
  return createArchivedReportProcessor({
    archive: archiveWith(aggregateXml()),
    reports,
    triage: triageDatabase(),
    analytics,
    rollupBudgetFactory: () => ({ remaining: budget }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date("2026-08-20T00:01:00.000Z"),
  });
}

function replayPoint(
  sourceIp: string,
  messageCount: number,
  overrides: Partial<{
    readonly reporter_org: string | null;
    readonly received_at: string;
    readonly period_start: number;
    readonly period_end: number;
    readonly dkim_evaluated: string;
    readonly spf_evaluated: string;
    readonly envelope_to: string | null;
  }> = {},
) {
  return {
    tenant_id: "default",
    report_id: 41,
    report_type: "dmarc-aggregate",
    policy_domain: "example.invalid",
    reporter_org: "Synthetic Reporter",
    received_at: "2026-08-20T00:00:00.000Z",
    period_start: 1_776_556_800,
    period_end: 1_776_643_200,
    source_ip: sourceIp,
    disposition: "reject",
    dkim_evaluated: "pass",
    spf_evaluated: "fail",
    provider_key: "",
    message_count: messageCount,
    envelope_to: null,
    ...overrides,
  };
}

function replayReportDatabase(
  points: readonly ReturnType<typeof replayPoint>[],
  failurePlan: {
    readonly activeReadFailureAt?: number;
    readonly finishFailures?: number;
  } = {},
) {
  let state: "pending" | "in-flight" | "completed" | "failed" = "pending";
  let failureDetail: string | null = null;
  let claimToken: string | null = null;
  let claimCount = 0;
  let activeReadCount = 0;
  let remainingFinishFailures = failurePlan.finishFailures ?? 0;
  const database: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      if (command.sql.includes("INSERT INTO dmarc_aggregate_arrival")) {
        return Promise.resolve({
          tenant_id: command.params[0],
          r2_key: command.params[1],
          policy_domain: command.params[2],
          received_at: command.params[3],
          parsed_at: command.params[4],
        } as T);
      }
      return Promise.resolve(
        (command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : { id: 41 }) as T,
      );
    },
    async all<T>(command: SqlCommand): Promise<readonly T[]> {
      await Promise.resolve();
      if (command.sql.includes("SET state = 'in-flight'")) {
        if (state !== "pending") return [];
        state = "in-flight";
        claimToken = String(command.params[0]);
        claimCount += 1;
        return [
          {
            tenant_id: "default",
            report_id: 41,
            claim_token: claimToken,
          },
        ] as unknown as readonly T[];
      }
      if (command.sql.includes("SET state = ?")) {
        if (remainingFinishFailures > 0) {
          remainingFinishFailures -= 1;
          throw new Error("synthetic finish failure");
        }
        if (state !== "in-flight" || claimToken === null || command.params[5] !== claimToken) {
          return [];
        }
        const next = command.params[0];
        if (next !== "completed" && next !== "failed") return [];
        state = next;
        failureDetail = typeof command.params[1] === "string" ? command.params[1] : null;
        claimToken = null;
        return [{ tenant_id: "default", report_id: 41 }] as unknown as readonly T[];
      }
      if (command.sql.includes("SET state = 'pending'")) {
        if (state !== "in-flight" || claimToken === null || command.params[3] !== claimToken) {
          return [];
        }
        state = "pending";
        failureDetail = null;
        claimToken = null;
        return [{ tenant_id: "default", report_id: 41 }] as unknown as readonly T[];
      }
      if (command.sql.includes("SELECT replay.tenant_id")) {
        activeReadCount += 1;
        if (activeReadCount === failurePlan.activeReadFailureAt) {
          throw new Error("synthetic active-claim read failure");
        }
        return state === "in-flight" && command.params[2] === claimToken
          ? ([{ tenant_id: "default", report_id: 41 }] as unknown as readonly T[])
          : [];
      }
      if (command.sql.includes("detail.source_ip")) {
        return state === "in-flight" && command.params[2] === claimToken
          ? (points as readonly T[])
          : [];
      }
      return [];
    },
    batch: () => Promise.resolve(),
  };
  return {
    database,
    cancel() {
      state = "failed";
      failureDetail = "Replay cancelled by an effective exclusion.";
      claimToken = null;
    },
    snapshot: () => ({ state, failureDetail, claimToken, claimCount }),
  };
}

function triageDatabase(): TriageDatabase {
  return {
    run: () => Promise.resolve({ changes: 1 }),
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
  };
}

function archiveWith(source: string) {
  return {
    get(): Promise<{ body: ReadableStream<Uint8Array> }> {
      const bytes = new TextEncoder().encode(source);
      return Promise.resolve({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      });
    },
  };
}

function message() {
  return {
    tenantId: "default",
    r2Key: "raw/dmarc-aggregate/2026-08-20/authenticity.xml",
    reportTypeHint: "dmarc-aggregate" as const,
    envelopeFrom: "bounce@receiver.example.invalid",
    envelopeTo: "token@reports.example.invalid",
    messageId: "<report@receiver.example.invalid>",
    receivedAt: "2026-08-20T00:00:00.000Z",
    rawSize: 512,
    sha256: "a".repeat(64),
  };
}

function aggregateXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>Synthetic Reporter</org_name>
    <email>reports@receiver.example.invalid</email>
    <report_id>authenticity-report</report_id>
    <date_range><begin>1776556800</begin><end>1776643200</end></date_range>
  </report_metadata>
  <policy_published><domain>example.invalid</domain><p>reject</p></policy_published>
  <record>
    <row>
      <source_ip>192.0.2.1</source_ip><count>100</count>
      <policy_evaluated><disposition>reject</disposition><dkim>pass</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>example.invalid</header_from></identifiers>
    <auth_results/>
  </record>
</feedback>`;
}
