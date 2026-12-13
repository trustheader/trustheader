import type { RelayCredential, RelayCredentialStore, RelaySendAttempt } from ".";

interface CredentialRow {
  tenant_id: string;
  credential_id: string;
  secret_hash: string;
  from_domain: string;
  envelope_allowlist_json: string;
  rate_limit_per_minute: number;
  state: "active" | "revoked";
  issued_at: string;
  revoked_at: string | null;
}

const MAX_REJECTED_RELAY_AUDIT_ROWS_PER_MINUTE = 10;

export function createD1RelayCredentialStore(
  database: Pick<D1Database, "prepare" | "batch">,
): RelayCredentialStore {
  return {
    async create(credential, rotatedFromCredentialId) {
      const result = await database
        .prepare(
          `INSERT INTO relay_credential (tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, rotated_from_credential_id, issued_at, revoked_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
           WHERE EXISTS (SELECT 1 FROM monitored_domain WHERE tenant_id = ? AND domain = ? AND is_active = 1)`,
        )
        .bind(
          credential.tenantId,
          credential.credentialId,
          credential.secretHash,
          credential.fromDomain,
          JSON.stringify(credential.envelopeAllowlist),
          credential.rateLimitPerMinute,
          credential.state,
          rotatedFromCredentialId ?? null,
          credential.issuedAt,
          credential.tenantId,
          credential.fromDomain,
        )
        .run();
      if (result.meta.changes !== 1) throw new Error("relay from domain is not active");
    },
    async rotate(credential, previousCredentialId) {
      const revokeStatement = database
        .prepare(
          `UPDATE relay_credential
           SET state = 'revoked', revoked_at = ?
           WHERE tenant_id = ? AND credential_id = ? AND state = 'active'
             AND EXISTS (SELECT 1 FROM monitored_domain WHERE tenant_id = ? AND domain = ? AND is_active = 1)`,
        )
        .bind(
          credential.issuedAt,
          credential.tenantId,
          previousCredentialId,
          credential.tenantId,
          credential.fromDomain,
        );
      const insertStatement = database
        .prepare(
          `INSERT INTO relay_credential (tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, rotated_from_credential_id, issued_at, revoked_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
           WHERE changes() = 1
             AND EXISTS (SELECT 1 FROM monitored_domain WHERE tenant_id = ? AND domain = ? AND is_active = 1)
             AND EXISTS (SELECT 1 FROM relay_credential WHERE tenant_id = ? AND credential_id = ? AND state = 'revoked' AND revoked_at = ?)
             AND NOT EXISTS (SELECT 1 FROM relay_credential WHERE tenant_id = ? AND rotated_from_credential_id = ?)`,
        )
        .bind(
          credential.tenantId,
          credential.credentialId,
          credential.secretHash,
          credential.fromDomain,
          JSON.stringify(credential.envelopeAllowlist),
          credential.rateLimitPerMinute,
          credential.state,
          previousCredentialId,
          credential.issuedAt,
          credential.tenantId,
          credential.fromDomain,
          credential.tenantId,
          previousCredentialId,
          credential.issuedAt,
          credential.tenantId,
          previousCredentialId,
        );
      const [revokeResult, insertResult] = await database.batch([revokeStatement, insertStatement]);
      const revoked = revokeResult?.meta?.changes === 1;
      const inserted = insertResult?.meta?.changes === 1;
      if (revoked && !inserted) {
        throw new Error("relay credential rotation could not insert its successor");
      }
      return revoked && inserted;
    },
    async find(tenantId, credentialId) {
      return rowToCredential(
        await database
          .prepare(
            `SELECT tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, issued_at, revoked_at FROM relay_credential WHERE tenant_id = ? AND credential_id = ?`,
          )
          .bind(tenantId, credentialId)
          .first<CredentialRow>(),
      );
    },
    async findByCredentialId(credentialId) {
      return rowToCredential(
        await database
          .prepare(
            `SELECT tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, issued_at, revoked_at FROM relay_credential WHERE credential_id = ? LIMIT 2`,
          )
          .bind(credentialId)
          .first<CredentialRow>(),
      );
    },
    async list(tenantId) {
      const rows = await database
        .prepare(
          `SELECT tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, issued_at, revoked_at FROM relay_credential WHERE tenant_id = ? ORDER BY issued_at DESC`,
        )
        .bind(tenantId)
        .all<CredentialRow>();
      return rows.results.flatMap((row) => {
        const credential = rowToCredential(row);
        return credential === null ? [] : [credential];
      });
    },
    async revoke(tenantId, credentialId, at) {
      const result = await database
        .prepare(
          `UPDATE relay_credential SET state = 'revoked', revoked_at = ? WHERE tenant_id = ? AND credential_id = ? AND state = 'active'`,
        )
        .bind(at, tenantId, credentialId)
        .run<{ meta?: { changes?: number } }>();
      return result.meta?.changes === 1;
    },
    async reserveSend(input) {
      const result = await database
        .prepare(
          `INSERT INTO relay_send (tenant_id, send_id, credential_id, from_domain, destination_hash, outcome, reason, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM relay_send WHERE tenant_id = ? AND credential_id = ? AND outcome IN ('accepted', 'delivered', 'delivery-failed') AND created_at >= ?) < ?`,
        )
        .bind(
          input.tenantId,
          input.sendId,
          input.credentialId,
          input.fromDomain,
          input.destinationHash,
          input.outcome,
          input.reason,
          input.createdAt,
          input.tenantId,
          input.credentialId,
          input.rateWindowStart,
          input.rateLimitPerMinute,
        )
        .run<{ meta?: { changes?: number } }>();
      return result.meta?.changes === 1;
    },
    async recordSend(input) {
      await insertAttempt(database, input);
    },
    async completeSend(tenantId, sendId, outcome, reason, at, providerMessageId) {
      const result = await database
        .prepare(
          `UPDATE relay_send SET outcome = ?, reason = ?, delivered_at = ?, provider_message_id = ? WHERE tenant_id = ? AND send_id = ? AND outcome = 'accepted'`,
        )
        .bind(
          outcome,
          reason,
          outcome === "delivered" ? at : null,
          outcome === "delivered" ? providerMessageId : null,
          tenantId,
          sendId,
        )
        .run<{ meta?: { changes?: number } }>();
      if (result.meta?.changes !== 1) {
        throw new Error("relay send completion was not persisted");
      }
    },
    async recordReportProof(input) {
      const result = await database
        .prepare(
          `INSERT INTO relay_report_proof (tenant_id, proof_id, send_id, expected_external_report_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          input.tenantId,
          input.proofId,
          input.sendId,
          input.expectedExternalReportId,
          input.createdAt,
        )
        .run<{ meta?: { changes?: number } }>();
      if (result.meta?.changes !== 1) throw new Error("relay report proof was not persisted");
    },
  };
}

async function insertAttempt(
  database: Pick<D1Database, "prepare">,
  input: RelaySendAttempt,
): Promise<void> {
  if (input.outcome.startsWith("rejected-") && input.credentialId !== null) {
    const parsedAt = Date.parse(input.createdAt);
    const windowStart = new Date(
      (Number.isFinite(parsedAt) ? parsedAt : Date.now()) - 60_000,
    ).toISOString();
    await database
      .prepare(
        `INSERT INTO relay_send (tenant_id, send_id, credential_id, from_domain, destination_hash, outcome, reason, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM relay_send WHERE tenant_id = ? AND credential_id = ? AND outcome LIKE 'rejected-%' AND created_at >= ?) < ?`,
      )
      .bind(
        input.tenantId,
        input.sendId,
        input.credentialId,
        input.fromDomain,
        input.destinationHash,
        input.outcome,
        input.reason,
        input.createdAt,
        input.tenantId,
        input.credentialId,
        windowStart,
        MAX_REJECTED_RELAY_AUDIT_ROWS_PER_MINUTE,
      )
      .run();
    return;
  }
  await database
    .prepare(
      `INSERT INTO relay_send (tenant_id, send_id, credential_id, from_domain, destination_hash, outcome, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      input.sendId,
      input.credentialId,
      input.fromDomain,
      input.destinationHash,
      input.outcome,
      input.reason,
      input.createdAt,
    )
    .run();
}
function rowToCredential(row: CredentialRow | null): RelayCredential | null {
  if (row === null) return null;
  try {
    const allowlist = JSON.parse(row.envelope_allowlist_json);
    if (!Array.isArray(allowlist) || !allowlist.every((value) => typeof value === "string"))
      return null;
    return {
      tenantId: row.tenant_id,
      credentialId: row.credential_id,
      secretHash: row.secret_hash,
      fromDomain: row.from_domain,
      envelopeAllowlist: allowlist,
      rateLimitPerMinute: row.rate_limit_per_minute,
      state: row.state,
      issuedAt: row.issued_at,
      revokedAt: row.revoked_at,
    };
  } catch {
    return null;
  }
}
