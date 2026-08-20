import type { MtaStsPolicyDocument, MtaStsPolicyMode } from '../shared/types';
import type {
  MtaStsPolicyRepository,
  MtaStsPolicyVersion,
} from './publication';

interface MtaStsVersionRow {
  tenant_id: string;
  domain: string;
  policy_id: string;
  mode: string;
  mx_patterns: string;
  max_age: number;
  body: string;
  created_at: string;
  published_at: string | null;
}

export function createD1MtaStsPolicyRepository(
  database: Pick<D1Database, 'prepare' | 'batch'>,
): MtaStsPolicyRepository {
  return {
    async writeCandidate(version) {
      const { tenantId, document, createdAt } = version;
      const pending = pendingMarker(document.policyId);
      try {
        const results = await database.batch([
          database
            .prepare(
              `INSERT INTO mta_sts_policy
               (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (tenant_id, domain) DO UPDATE SET
               policy_id = excluded.policy_id,
               mode = excluded.mode,
               mx_patterns = excluded.mx_patterns,
               max_age = excluded.max_age,
               published_at = excluded.published_at
             WHERE mta_sts_policy.published_at NOT LIKE 'pending:%'
               AND mta_sts_policy.published_at NOT LIKE 'removing:%'`,
            )
            .bind(
              tenantId,
              document.domain,
              document.policyId,
              document.mode,
              JSON.stringify(document.mxPatterns),
              document.maxAge,
              pending,
            ),
          database
            .prepare(
              `INSERT INTO mta_sts_policy_version
               (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
                created_at, published_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
             WHERE EXISTS (
               SELECT 1 FROM mta_sts_policy
               WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                 AND published_at = ?
             )`,
            )
            .bind(
              tenantId,
              document.domain,
              document.policyId,
              document.mode,
              JSON.stringify(document.mxPatterns),
              document.maxAge,
              document.body,
              createdAt,
              tenantId,
              document.domain,
              document.policyId,
              pending,
            ),
        ]);
        return results[0]?.meta.changes === 1 && results[1]?.meta.changes === 1;
      } catch (error) {
        if (
          isUniqueConstraintError(error) &&
          (await hasIdenticalPendingCandidate(database, version))
        ) {
          return false;
        }
        throw error;
      }
    },

    async findVersion(tenantId, domain, policyId) {
      const row = await database
        .prepare(
          `SELECT tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
                  created_at, published_at
           FROM mta_sts_policy_version
           WHERE tenant_id = ? AND domain = ? AND policy_id = ?`,
        )
        .bind(tenantId, domain, policyId)
        .first<MtaStsVersionRow>();
      return decodeVersion(row);
    },

    async findCurrent(tenantId, domain) {
      const row = await database
        .prepare(
          `SELECT v.tenant_id, v.domain, v.policy_id, v.mode, v.mx_patterns,
                  v.max_age, v.body, v.created_at, v.published_at
           FROM mta_sts_policy AS p
           LEFT JOIN mta_sts_policy_version AS v
             ON v.tenant_id = p.tenant_id
            AND v.domain = p.domain
            AND v.policy_id = p.policy_id
           WHERE p.tenant_id = ? AND p.domain = ?`,
        )
        .bind(tenantId, domain)
        .first<MtaStsVersionRow>();
      return decodeVersion(row);
    },

    async markPublished(tenantId, domain, policyId, publishedAt) {
      const pending = pendingMarker(policyId);
      const results = await database.batch([
        database
          .prepare(
            `UPDATE mta_sts_policy
             SET published_at = ?
             WHERE tenant_id = ? AND domain = ? AND policy_id = ?
               AND published_at = ?`,
          )
          .bind(publishedAt, tenantId, domain, policyId, pending),
        database
          .prepare(
            `UPDATE mta_sts_policy_version
             SET published_at = ?
             WHERE tenant_id = ? AND domain = ? AND policy_id = ?
               AND published_at IS NULL
               AND EXISTS (
                 SELECT 1 FROM mta_sts_policy
                 WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                   AND published_at = ?
               )`,
          )
          .bind(
            publishedAt,
            tenantId,
            domain,
            policyId,
            tenantId,
            domain,
            policyId,
            publishedAt,
          ),
      ]);
      return results[0]?.meta.changes === 1 && results[1]?.meta.changes === 1;
    },

    async claimRemoval(tenantId, domain, policyId) {
      const result = await database
        .prepare(
          `UPDATE mta_sts_policy
           SET published_at = ?
           WHERE tenant_id = ? AND domain = ? AND policy_id = ?
             AND published_at NOT LIKE 'pending:%'
             AND (
               published_at NOT LIKE 'removing:%'
               OR published_at = ?
             )`,
        )
        .bind(
          removingMarker(policyId),
          tenantId,
          domain,
          policyId,
          removingMarker(policyId),
        )
        .run();
      return result.meta.changes === 1;
    },

    async deleteCurrent(tenantId, domain, policyId) {
      const result = await database
        .prepare(
          `DELETE FROM mta_sts_policy
           WHERE tenant_id = ? AND domain = ? AND policy_id = ?
             AND published_at = ?`,
        )
        .bind(tenantId, domain, policyId, removingMarker(policyId))
        .run();
      return result.meta.changes === 1;
    },
  };
}

function pendingMarker(policyId: string): string {
  return `pending:${policyId}`;
}

function removingMarker(policyId: string): string {
  return `removing:${policyId}`;
}

async function hasIdenticalPendingCandidate(
  database: Pick<D1Database, 'prepare'>,
  version: MtaStsPolicyVersion,
): Promise<boolean> {
  const row = await database
    .prepare(
      `SELECT policy_id FROM mta_sts_policy
       WHERE tenant_id = ? AND domain = ? AND policy_id = ? AND published_at = ?`,
    )
    .bind(
      version.tenantId,
      version.document.domain,
      version.document.policyId,
      pendingMarker(version.document.policyId),
    )
    .first<{ policy_id: string }>();
  return row?.policy_id === version.document.policyId;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes('UNIQUE constraint failed')
  );
}

function decodeVersion(
  row: MtaStsVersionRow | null,
): MtaStsPolicyVersion | null {
  if (
    row === null ||
    !validMode(row.mode) ||
    !Number.isSafeInteger(row.max_age) ||
    row.max_age < 0 ||
    row.max_age > 31_557_600
  ) {
    return null;
  }
  let mxPatterns: unknown;
  try {
    mxPatterns = JSON.parse(row.mx_patterns);
  } catch {
    return null;
  }
  if (
    !Array.isArray(mxPatterns) ||
    mxPatterns.some((item) => typeof item !== 'string')
  ) {
    return null;
  }
  const document: MtaStsPolicyDocument = {
    domain: row.domain,
    policyId: row.policy_id,
    mode: row.mode,
    mxPatterns,
    maxAge: row.max_age,
    body: row.body,
  };
  return {
    tenantId: row.tenant_id,
    document,
    createdAt: row.created_at,
    publishedAt: row.published_at,
  };
}

function validMode(value: string): value is MtaStsPolicyMode {
  return value === 'none' || value === 'testing' || value === 'enforce';
}
