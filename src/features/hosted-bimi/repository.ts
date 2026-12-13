import type { HostedBimiAssetRecord, HostedBimiRepository } from ".";

interface HostedBimiRow {
  readonly tenant_id: string;
  readonly domain: string;
  readonly logo_key: string | null;
  readonly certificate_key: string | null;
  readonly logo_sha256: string | null;
  readonly certificate_expires_at: string | null;
  readonly certificate_sha256: string | null;
}

export function createD1HostedBimiRepository(
  database: Pick<D1Database, "prepare">,
): HostedBimiRepository {
  return {
    async find(tenantId, domain) {
      const result = await database
        .prepare(
          `SELECT d.tenant_id, d.domain, a.logo_key, a.certificate_key,
                a.logo_sha256, a.certificate_sha256,a.certificate_expires_at
           FROM monitored_domain AS d
           LEFT JOIN hosted_bimi_asset AS a
             ON a.tenant_id = d.tenant_id AND a.domain = d.domain
          WHERE d.tenant_id = ? AND d.domain = ? AND d.is_active = 1`,
        )
        .bind(tenantId, domain)
        .all<HostedBimiRow>();
      return result.results.length === 1 ? fromRow(result.results[0]) : null;
    },
    async findPublic(domain) {
      const result = await database
        .prepare(
          `SELECT d.tenant_id, d.domain, a.logo_key, a.certificate_key,
                a.logo_sha256, a.certificate_sha256,a.certificate_expires_at
           FROM monitored_domain AS d
           JOIN hosted_bimi_asset AS a
             ON a.tenant_id = d.tenant_id AND a.domain = d.domain
          WHERE d.domain = ? AND d.is_active = 1`,
        )
        .bind(domain)
        .all<HostedBimiRow>();
      return result.results.length === 1 ? fromRow(result.results[0]) : null;
    },
    async save(input) {
      const at = new Date().toISOString();
      await database
        .prepare(
          `INSERT INTO hosted_bimi_asset (
           tenant_id, domain, logo_key, certificate_key, logo_sha256, certificate_sha256, created_at, updated_at,certificate_expires_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM monitored_domain WHERE tenant_id = ? AND domain = ? AND is_active = 1
          )
         ON CONFLICT(tenant_id, domain) DO UPDATE SET
           logo_key = excluded.logo_key,
           certificate_key = excluded.certificate_key,
           logo_sha256 = excluded.logo_sha256,
           certificate_sha256 = excluded.certificate_sha256,certificate_expires_at=excluded.certificate_expires_at,
           updated_at = excluded.updated_at`,
        )
        .bind(
          input.tenantId,
          input.domain,
          input.logoKey,
          input.certificateKey,
          input.logoSha256,
          input.certificateSha256,
          at,
          at,
          input.certificateExpiresAt ?? null,
          input.tenantId,
          input.domain,
        )
        .run();
    },
  };
}

function fromRow(row: HostedBimiRow | undefined): HostedBimiAssetRecord | null {
  if (row === undefined) return null;
  return {
    tenantId: row.tenant_id,
    domain: row.domain,
    logoKey: row.logo_key,
    certificateKey: row.certificate_key,
    logoSha256: row.logo_sha256,
    certificateSha256: row.certificate_sha256,
    certificateExpiresAt: row.certificate_expires_at,
  };
}
