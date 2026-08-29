import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1SyntheticTriageControlStore } from "../../src/storage/synthetic-triage-control";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

const TENANT_A = "synthetic-control-a";
const TENANT_B = "synthetic-control-b";
const RESOLVED_AT = "2026-08-29T12:00:00.000Z";

beforeAll(async () => {
  await applyD1Migrations(database(), env.TEST_MIGRATIONS);
  for (const tenantId of [TENANT_A, TENANT_B]) {
    await database()
      .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, tenantId, "2026-08-29T00:00:00.000Z")
      .run();
  }
});

describe("synthetic triage control against the applied schema", () => {
  it("resolves and audits the exact pair, preserves the rows, and is matching-state idempotent", async () => {
    const r2Key = archiveKey("EXACTPAIR");
    await insertPair(TENANT_A, r2Key);
    const store = createD1SyntheticTriageControlStore(database());

    const first = await store.resolve({ tenantId: TENANT_A, r2Key, resolvedAt: RESOLVED_AT });
    const repeated = await store.resolve({
      tenantId: TENANT_A,
      r2Key,
      resolvedAt: "2026-08-29T12:01:00.000Z",
    });

    expect(first).toMatchObject({ status: "resolved", rows: [{}, {}] });
    expect(repeated).toEqual({ ...first, status: "already-resolved" });
    await expect(
      database()
        .prepare(
          `SELECT kind, attachment_index, error_code, reprocess_status, resolved_at
           FROM ingest_triage WHERE tenant_id = ? AND r2_key = ? ORDER BY attachment_index DESC`,
        )
        .bind(TENANT_A, r2Key)
        .all(),
    ).resolves.toMatchObject({
      results: [
        {
          kind: "processing-failure",
          attachment_index: 0,
          error_code: "broken-invariant",
          reprocess_status: "resolved",
          resolved_at: RESOLVED_AT,
        },
        {
          kind: "dead-letter",
          attachment_index: -1,
          error_code: "broken-invariant",
          reprocess_status: "resolved",
          resolved_at: RESOLVED_AT,
        },
      ],
    });
    await expect(
      database()
        .prepare(
          `SELECT reason, resolved_at FROM synthetic_triage_resolution
           WHERE tenant_id = ? AND r2_key = ?`,
        )
        .bind(TENANT_A, r2Key)
        .first(),
    ).resolves.toEqual({
      reason: "deployed-browser-synthetic-control",
      resolved_at: RESOLVED_AT,
    });
  });

  it("leaves zero, one, extra, and foreign-tenant rows unchanged", async () => {
    const store = createD1SyntheticTriageControlStore(database());
    const absentKey = archiveKey("ABSENTPAIR");
    const oneKey = archiveKey("ONEPAIR00");
    const extraKey = archiveKey("EXTRAPAIR");
    const foreignKey = archiveKey("FOREIGN00");
    const smtpKey = archiveKey("SMTPPAIR0");
    await insertTriage(TENANT_A, oneKey, "processing-failure", 0);
    await insertPair(TENANT_A, extraKey);
    await insertTriage(TENANT_A, extraKey, "malformed", 1);
    await insertPair(TENANT_B, foreignKey);
    await insertPair(TENANT_A, smtpKey);
    await database()
      .prepare(
        "UPDATE ingest_receipt_event SET ingest_origin = 'smtp' WHERE tenant_id = ? AND r2_key = ?",
      )
      .bind(TENANT_A, smtpKey)
      .run();

    for (const r2Key of [absentKey, oneKey, extraKey, foreignKey, smtpKey]) {
      await expect(
        store.resolve({ tenantId: TENANT_A, r2Key, resolvedAt: RESOLVED_AT }),
      ).resolves.toEqual({ status: "cardinality-mismatch" });
    }

    await expect(
      database()
        .prepare(
          `SELECT COUNT(*) AS count FROM ingest_triage
           WHERE reprocess_status = 'resolved' AND r2_key IN (?, ?, ?, ?)`,
        )
        .bind(oneKey, extraKey, foreignKey, smtpKey)
        .first(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      database()
        .prepare(
          `SELECT COUNT(*) AS count FROM synthetic_triage_resolution
           WHERE r2_key IN (?, ?, ?, ?, ?)`,
        )
        .bind(absentKey, oneKey, extraKey, foreignKey, smtpKey)
        .first(),
    ).resolves.toEqual({ count: 0 });
  });
});

async function insertPair(tenantId: string, r2Key: string): Promise<void> {
  await insertTriage(tenantId, r2Key, "processing-failure", 0);
  await insertTriage(tenantId, r2Key, "dead-letter", -1);
}

async function insertTriage(
  tenantId: string,
  r2Key: string,
  kind: "processing-failure" | "dead-letter" | "malformed",
  attachmentIndex: number,
): Promise<void> {
  await database()
    .prepare(
      `INSERT OR IGNORE INTO ingest_receipt_event
        (tenant_id, r2_key, reporter_domain, received_at, ingest_origin)
       VALUES (?, ?, 'invalid', '2026-08-29T11:59:00.000Z', 'operator-upload')`,
    )
    .bind(tenantId, r2Key)
    .run();
  await database()
    .prepare(
      `INSERT INTO ingest_triage (
        tenant_id, r2_key, policy_domain, kind, report_type_hint, detected_report_type,
        requested_report_type, attachment_index, attachment_filename,
        attachment_content_type, envelope_from, envelope_to, message_id,
        received_at, raw_size, sha256, error_code, error_detail, attempt_count,
        reprocess_status, first_seen_at, last_seen_at, resolved_at
      ) VALUES (?, ?, 'example.invalid', ?, 'dmarc-aggregate', 'dmarc-aggregate',
        NULL, ?, NULL, NULL, 'operator-upload@invalid', 'reports@example.invalid', NULL,
        '2026-08-29T11:59:00.000Z', 100, ?, 'broken-invariant',
        'deliberate deployed-browser control', 1, 'pending',
        '2026-08-29T12:00:00.000Z', '2026-08-29T12:00:00.000Z', NULL)`,
    )
    .bind(tenantId, r2Key, kind, attachmentIndex, "a".repeat(64))
    .run();
}

function archiveKey(seed: string): string {
  const ulid = `${seed}${"0".repeat(26)}`.slice(0, 26).replaceAll("I", "J");
  return `raw/dmarc-aggregate/2026-08-29/${ulid}.xml`;
}

function database(): D1Database {
  if (env.DB === undefined) throw new Error("required D1 binding is missing");
  return env.DB;
}
