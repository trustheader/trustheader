import { expect, it, vi } from "vitest";

import {
  countUnknownTriage,
  listTriage,
  recordResolvedDuplicateTriage,
  recordTriage,
  requestTriageReprocess,
  resolveClassifiedTriage,
  type TriageDatabase,
  type TriageSqlCommand,
} from "../../src/storage/triage";

it("records one resolved duplicate outcome safely across queue retries", async () => {
  const commands: TriageSqlCommand[] = [];
  const db: TriageDatabase = {
    run(command) {
      commands.push(command);
      return Promise.resolve({ changes: 1 });
    },
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
  };
  const message = {
    ...messageBody(),
    r2Key: "raw/dmarc-aggregate/2026-08-18/duplicate.xml",
    reportTypeHint: "dmarc-aggregate" as const,
  };
  const input = {
    message,
    policyDomain: "example.invalid",
    detectedReportType: "dmarc-aggregate" as const,
    attachmentIndex: 0,
    attempts: 1,
    observedAt: "2026-08-18T01:02:03.000Z",
  };

  await recordResolvedDuplicateTriage(db, input);
  await recordResolvedDuplicateTriage(db, {
    ...input,
    attempts: 2,
    observedAt: "2026-08-18T01:03:03.000Z",
  });

  expect(commands).toHaveLength(2);
  for (const command of commands) {
    expect(command.sql).toContain("INSERT INTO ingest_triage");
    expect(command.sql).toContain("ON CONFLICT (tenant_id, r2_key, kind, attachment_index)");
    expect(command.sql).toContain("reprocess_status = 'resolved'");
    expect(command.params).toEqual(
      expect.arrayContaining([
        "default",
        message.r2Key,
        "example.invalid",
        "duplicate",
        "dmarc-aggregate",
        "duplicate-report",
      ]),
    );
    expect(command.params).toContain(null);
  }
});

it("records unknown payload metadata idempotently for operator triage", async () => {
  const run = vi.fn((command: TriageSqlCommand) => {
    void command;
    return Promise.resolve({ changes: 1 });
  });
  const db: TriageDatabase = {
    run,
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
  };

  await recordTriage(db, {
    message: messageBody(),
    policyDomain: "example.invalid",
    kind: "unknown",
    detectedReportType: "unknown",
    attachmentIndex: 0,
    attachmentFilename: "synthetic.bin",
    attachmentContentType: "application/octet-stream",
    errorCode: "unclassified-payload",
    errorDetail: "payload format was not recognised",
    attempts: 1,
    observedAt: "2026-08-18T01:02:03.000Z",
  });

  expect(run).toHaveBeenCalledOnce();
  const command = run.mock.calls[0]?.[0];
  expect(command?.sql).toContain("INSERT INTO ingest_triage");
  expect(command?.sql).toContain("ON CONFLICT");
  expect(command?.sql).toContain("reprocess_status = 'pending'");
  expect(command?.sql).toContain("resolved_at = NULL");
  expect(command?.sql).toContain("policy_domain");
  expect(command?.sql.match(/\?/gu)).toHaveLength(command?.params.length ?? 0);
  expect(command?.params).toEqual(
    expect.arrayContaining([
      "default",
      "raw/unknown/2026-08-18/synthetic.eml",
      "example.invalid",
      "unknown",
      "synthetic.bin",
      "application/octet-stream",
      "unclassified-payload",
    ]),
  );
});

it("records an explicit null domain when parsing has not established one", async () => {
  const commands: TriageSqlCommand[] = [];
  const db: TriageDatabase = {
    run(command) {
      commands.push(command);
      return Promise.resolve({ changes: 1 });
    },
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
  };

  await recordTriage(db, {
    message: messageBody(),
    policyDomain: null,
    kind: "malformed",
    detectedReportType: "unknown",
    attachmentIndex: 0,
    attachmentFilename: null,
    attachmentContentType: null,
    errorCode: "decode-failed",
    errorDetail: "payload could not be decoded",
    attempts: 1,
    observedAt: "2026-08-18T01:02:03.000Z",
  });

  expect(commands[0]?.params[2]).toBeNull();
});

it("lists diagnostic context and exposes durable unknown volume", async () => {
  const row = {
    id: 7,
    tenant_id: "default",
    r2_key: "raw/unknown/2026-08-18/synthetic.eml",
    kind: "unknown",
    report_type_hint: "unknown",
    detected_report_type: "unknown",
    requested_report_type: null,
    attachment_index: 0,
    attachment_filename: "synthetic.bin",
    attachment_content_type: "application/octet-stream",
    envelope_from: "sender@example.invalid",
    envelope_to: "recipient@example.invalid",
    message_id: null,
    received_at: "2026-08-18T01:00:00.000Z",
    raw_size: 3,
    sha256: "a".repeat(64),
    error_code: "unclassified-payload",
    error_detail: "payload format was not recognised",
    attempt_count: 1,
    reprocess_status: "pending",
    first_seen_at: "2026-08-18T01:02:03.000Z",
    last_seen_at: "2026-08-18T01:02:03.000Z",
    resolved_at: null,
  } as const;
  const db: TriageDatabase = {
    run: () => Promise.resolve({ changes: 0 }),
    all: <T>() => Promise.resolve([row as T]),
    first: <T>() => Promise.resolve({ count: 4 } as T),
  };

  await expect(listTriage(db, "default", 25)).resolves.toEqual([row]);
  await expect(countUnknownTriage(db, "default")).resolves.toBe(4);
});

it("reclassifies a retained payload and requests local reprocessing", async () => {
  const commands: TriageSqlCommand[] = [];
  const db: TriageDatabase = {
    run: () => Promise.resolve({ changes: 0 }),
    all<T>(command: TriageSqlCommand) {
      commands.push(command);
      return Promise.resolve([{ id: 7 }] as T[]);
    },
    first: () => Promise.resolve(null),
  };

  await expect(
    requestTriageReprocess(db, {
      tenantId: "default",
      id: 7,
      reportType: "dmarc-aggregate",
      requestedAt: "2026-08-18T02:00:00.000Z",
    }),
  ).resolves.toBe(true);
  expect(commands[0]?.sql).toContain("reprocess_status = 'requested'");
  expect(commands[0]?.sql).toContain("RETURNING id");
  expect(commands[0]?.params).toEqual([
    "dmarc-aggregate",
    "2026-08-18T02:00:00.000Z",
    "default",
    7,
  ]);
});

it("resolves only classification triage for one tenant-bound attachment", async () => {
  const commands: TriageSqlCommand[] = [];
  const db: TriageDatabase = {
    run: () => Promise.resolve({ changes: 0 }),
    all<T>(command: TriageSqlCommand) {
      commands.push(command);
      return Promise.resolve([{ id: 7 }, { id: 8 }] as T[]);
    },
    first: () => Promise.resolve(null),
  };

  await expect(
    resolveClassifiedTriage(db, {
      tenantId: "default",
      r2Key: "raw/unknown/2026-08-18/synthetic.eml",
      attachmentIndex: 0,
      resolvedAt: "2026-08-18T03:00:00.000Z",
    }),
  ).resolves.toBe(2);
  expect(commands[0]?.sql).toContain("reprocess_status = 'resolved'");
  expect(commands[0]?.sql).toContain("RETURNING id");
  expect(commands[0]?.sql).toContain(
    "kind IN ('unknown', 'malformed', 'processing-failure', 'unmonitored', 'unsupported')",
  );
  expect(commands[0]?.params).toEqual([
    "default",
    "raw/unknown/2026-08-18/synthetic.eml",
    0,
    "2026-08-18T03:00:00.000Z",
  ]);
});

function messageBody() {
  return {
    tenantId: "default",
    r2Key: "raw/unknown/2026-08-18/synthetic.eml",
    reportTypeHint: "unknown" as const,
    envelopeFrom: "sender@example.invalid",
    envelopeTo: "recipient@example.invalid",
    messageId: null,
    receivedAt: "2026-08-18T01:00:00.000Z",
    rawSize: 3,
    sha256: "a".repeat(64),
  };
}
