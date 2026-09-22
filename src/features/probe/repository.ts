import type { ProbeAddress, ProbeAddressStore, ProbeResult, ProbeVerdict } from ".";

interface AddressRow {
  tenant_id: string;
  domain: string;
  token_hash: string;
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
}
interface ResultRow {
  tenant_id: string;
  result_id: string;
  domain: string;
  received_at: string;
  verdicts_json: string;
  explanation_json: string;
}

export function createD1ProbeAddressStore(
  database: Pick<D1Database, "prepare">,
): ProbeAddressStore {
  return {
    async issue(address) {
      const result = await database
        .prepare(
          `INSERT INTO probe_address (tenant_id, domain, token_hash, issued_at, expires_at, revoked_at)
           SELECT ?, ?, ?, ?, ?, NULL
           WHERE EXISTS (SELECT 1 FROM monitored_domain WHERE tenant_id = ? AND domain = ? AND is_active = 1)
           ON CONFLICT(tenant_id, domain) DO UPDATE SET token_hash = excluded.token_hash, issued_at = excluded.issued_at, expires_at = excluded.expires_at, revoked_at = NULL`,
        )
        .bind(
          address.tenantId,
          address.domain,
          address.tokenHash,
          address.issuedAt,
          address.expiresAt,
          address.tenantId,
          address.domain,
        )
        .run();
      if (result.meta.changes !== 1) throw new Error("probe domain is not active");
    },
    async findByTokenHash(tokenHash, at) {
      return rowToAddress(
        await database
          .prepare(
            `SELECT tenant_id, domain, token_hash, issued_at, expires_at, revoked_at FROM probe_address WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 2`,
          )
          .bind(tokenHash, at)
          .first<AddressRow>(),
      );
    },
    async find(tenantId, domain) {
      return rowToAddress(
        await database
          .prepare(
            `SELECT tenant_id, domain, token_hash, issued_at, expires_at, revoked_at FROM probe_address WHERE tenant_id = ? AND domain = ?`,
          )
          .bind(tenantId, domain)
          .first<AddressRow>(),
      );
    },
    async revoke(tenantId, domain, at) {
      const result = await database
        .prepare(
          `UPDATE probe_address SET revoked_at = ? WHERE tenant_id = ? AND domain = ? AND revoked_at IS NULL`,
        )
        .bind(at, tenantId, domain)
        .run<{ meta?: { changes?: number } }>();
      return result.meta?.changes === 1;
    },
    async saveResult(result) {
      await database
        .prepare(
          `INSERT INTO probe_result (tenant_id, result_id, domain, received_at, verdicts_json, explanation_json) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          result.tenantId,
          result.resultId,
          result.domain,
          result.receivedAt,
          JSON.stringify(result.verdicts),
          JSON.stringify(result.explanations),
        )
        .run();
    },
    async listResults(tenantId, domain, limit) {
      const rows = await database
        .prepare(
          `SELECT tenant_id, result_id, domain, received_at, verdicts_json, explanation_json FROM probe_result WHERE tenant_id = ? AND domain = ? ORDER BY received_at DESC LIMIT ?`,
        )
        .bind(tenantId, domain, limit)
        .all<ResultRow>();
      return rows.results.flatMap((row) => {
        const result = rowToResult(row);
        return result === null ? [] : [result];
      });
    },
  };
}

function rowToAddress(row: AddressRow | null): ProbeAddress | null {
  return row === null
    ? null
    : {
        tenantId: row.tenant_id,
        domain: row.domain,
        tokenHash: row.token_hash,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
      };
}
function rowToResult(row: ResultRow): ProbeResult | null {
  try {
    const verdicts = JSON.parse(row.verdicts_json);
    const explanations = JSON.parse(row.explanation_json);
    if (
      !Array.isArray(verdicts) ||
      !Array.isArray(explanations) ||
      !verdicts.every(validVerdict) ||
      !explanations.every((item) => typeof item === "string")
    )
      return null;
    return {
      tenantId: row.tenant_id,
      resultId: row.result_id,
      domain: row.domain,
      receivedAt: row.received_at,
      verdicts,
      explanations,
    };
  } catch {
    return null;
  }
}
function validVerdict(value: unknown): value is ProbeVerdict {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ProbeVerdict).method === "string" &&
    typeof (value as ProbeVerdict).result === "string"
  );
}
