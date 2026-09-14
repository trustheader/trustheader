import type { MtaStsPolicyDocument, MtaStsPolicyMode } from "../shared/types";
import type {
  MtaStsInitialPreparationRepository,
  MtaStsInitialRepositoryState,
} from "./initial-preparation";
import type { MtaStsPolicyRepository, MtaStsPolicyVersion } from "./publication";
import { serializeMtaStsPolicy } from "./serving";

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

interface MtaStsCurrentRow {
  tenant_id: string;
  domain: string;
  policy_id: string;
  mode: string;
  mx_patterns: string;
  max_age: number;
  published_at: string | null;
}

export function createD1MtaStsPolicyRepository(
  database: Pick<D1Database, "prepare" | "batch">,
): MtaStsPolicyRepository & MtaStsInitialPreparationRepository {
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

    async inspectInitial(tenantId, domain): Promise<MtaStsInitialRepositoryState> {
      const snapshot = await database.batch([
        database
          .prepare(
            `SELECT tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
           FROM mta_sts_policy
           WHERE tenant_id = ? AND domain = ?`,
          )
          .bind(tenantId, domain),
        database
          .prepare(
            `SELECT tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
                    created_at, published_at
             FROM mta_sts_policy_version
             WHERE tenant_id = ? AND domain = ?
               AND policy_id = (
                 SELECT policy_id FROM mta_sts_policy
                 WHERE tenant_id = ? AND domain = ?
               )`,
          )
          .bind(tenantId, domain, tenantId, domain),
        database
          .prepare(
            `SELECT policy_id
             FROM mta_sts_policy_version
             WHERE tenant_id = ? AND domain = ?
             LIMIT 1`,
          )
          .bind(tenantId, domain),
      ]);
      const current = (snapshot[0]?.results[0] as MtaStsCurrentRow | undefined) ?? null;
      const versionRow = (snapshot[1]?.results[0] as MtaStsVersionRow | undefined) ?? null;
      const hasHistory = snapshot[2]?.results.length !== 0;

      if (current === null) {
        return hasHistory ? { status: "corrupt", reason: "orphan" } : { status: "absent" };
      }

      const currentDocument = decodeCurrentDocument(current);
      if (
        current.tenant_id !== tenantId ||
        current.domain !== domain ||
        currentDocument === null ||
        !validPublicationMarker(current)
      ) {
        return { status: "corrupt", reason: "current" };
      }

      const version = decodeVersion(versionRow);
      if (
        version === null ||
        version.tenantId !== tenantId ||
        version.document.domain !== domain ||
        !validVersionTimestamps(version) ||
        !sameCurrentDocument(currentDocument, version.document) ||
        version.document.body !== serializeMtaStsPolicy(version.document)
      ) {
        return { status: "corrupt", reason: "history" };
      }
      if (!historyPublicationMatches(current, version)) {
        return { status: "corrupt", reason: "conflict" };
      }

      return {
        status: "present",
        version,
        discovery: current.published_at?.startsWith("pending:") === true ? "pending" : "published",
        publicationMarker: current.published_at as string,
      };
    },

    async createInitial(version) {
      if (version.publishedAt !== null) {
        throw new Error("Initial MTA-STS policy must start pending");
      }
      const { tenantId, document, createdAt } = version;
      const pending = pendingMarker(document.policyId);
      // The second SELECT deliberately raises a constraint error whenever the
      // winning current insert happened but its guard is no longer true. D1
      // rolls back the entire batch on that error, so neither half of the
      // current/history pair can survive a deactivation or retained-history
      // conflict.
      const results = await database.batch([
        database
          .prepare(
            `INSERT INTO mta_sts_policy
               (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
             SELECT ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM monitored_domain
               WHERE tenant_id = ? AND domain = ? AND is_active = 1
             )
               AND NOT EXISTS (
                 SELECT 1 FROM mta_sts_policy
                 WHERE tenant_id = ? AND domain = ?
               )`,
          )
          .bind(
            // Winning history insert.
            tenantId,
            document.domain,
            document.policyId,
            document.mode,
            JSON.stringify(document.mxPatterns),
            document.maxAge,
            pending,
            tenantId,
            document.domain,
            tenantId,
            document.domain,
          ),
        database
          .prepare(
            `INSERT INTO mta_sts_policy_version
               (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
                created_at, published_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
             WHERE changes() = 1
               AND EXISTS (
                 SELECT 1 FROM monitored_domain
                 WHERE tenant_id = ? AND domain = ? AND is_active = 1
               )
               AND EXISTS (
                 SELECT 1 FROM mta_sts_policy
                 WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                   AND published_at = ?
               )
               AND NOT EXISTS (
                 SELECT 1 FROM mta_sts_policy_version
                 WHERE tenant_id = ? AND domain = ? AND policy_id <> ?
               )
             UNION ALL
             SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
             WHERE changes() = 1
               AND EXISTS (
                 SELECT 1 FROM monitored_domain
                 WHERE tenant_id = ? AND domain = ? AND is_active = 1
               )
               AND EXISTS (
                 SELECT 1 FROM mta_sts_policy
                 WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                   AND published_at = ?
               )
               AND EXISTS (
                 SELECT 1 FROM mta_sts_policy_version
                 WHERE tenant_id = ? AND domain = ? AND policy_id <> ?
               )
             UNION ALL
             SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
             WHERE changes() = 1
               AND NOT (
                 EXISTS (
                   SELECT 1 FROM monitored_domain
                   WHERE tenant_id = ? AND domain = ? AND is_active = 1
                 )
                 AND EXISTS (
                   SELECT 1 FROM mta_sts_policy
                   WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                     AND published_at = ?
                 )
               )`,
          )
          .bind(
            // Winning history insert values.
            tenantId,
            document.domain,
            document.policyId,
            document.mode,
            JSON.stringify(document.mxPatterns),
            document.maxAge,
            document.body,
            createdAt,
            // Winning history active-domain guard.
            tenantId,
            document.domain,
            // Winning history current-row guard.
            tenantId,
            document.domain,
            document.policyId,
            pending,
            // Winning history retained-history guard.
            tenantId,
            document.domain,
            document.policyId,
            // Retained-history conflict active-domain guard.
            tenantId,
            document.domain,
            // Retained-history conflict current-row guard.
            tenantId,
            document.domain,
            document.policyId,
            pending,
            // Retained-history conflict history guard.
            tenantId,
            document.domain,
            document.policyId,
            // Active/current guard failure branch.
            tenantId,
            document.domain,
            tenantId,
            document.domain,
            document.policyId,
            pending,
          ),
      ]);
      const currentChanges = resultChanges(results[0]);
      const historyChanges = resultChanges(results[1]);
      if (currentChanges === 1 && historyChanges === 1) return "created";
      if (currentChanges === 0 && historyChanges === 0) return "already-present";
      throw new Error("Initial MTA-STS policy creation was not atomic");
    },

    async refreshInitial(expected, replacement) {
      if (replacement.publishedAt !== null) {
        throw new Error("Refreshed MTA-STS policy must start pending");
      }
      const old = expected.version.document;
      const next = replacement.document;
      const oldMx = JSON.stringify(old.mxPatterns);
      const nextMx = JSON.stringify(next.mxPatterns);
      const pending = pendingMarker(next.policyId);
      try {
        const results = await database.batch([
          database
            .prepare(
              `UPDATE mta_sts_policy
               SET policy_id = ?, mode = ?, mx_patterns = ?, max_age = ?, published_at = ?
               WHERE tenant_id = ? AND domain = ?
                 AND policy_id = ? AND mode = ? AND mx_patterns = ? AND max_age = ?
                 AND published_at = ?
                 AND EXISTS (
                   SELECT 1 FROM monitored_domain
                   WHERE tenant_id = ? AND domain = ? AND is_active = 1
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM mta_sts_policy_version
                   WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                 )`,
            )
            .bind(
              next.policyId,
              next.mode,
              nextMx,
              next.maxAge,
              pending,
              replacement.tenantId,
              next.domain,
              old.policyId,
              old.mode,
              oldMx,
              old.maxAge,
              expected.publicationMarker,
              replacement.tenantId,
              next.domain,
              replacement.tenantId,
              next.domain,
              next.policyId,
            ),
          database
            .prepare(
              `INSERT INTO mta_sts_policy_version
                 (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
                  created_at, published_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
               WHERE changes() = 1
                 AND EXISTS (
                   SELECT 1 FROM monitored_domain
                   WHERE tenant_id = ? AND domain = ? AND is_active = 1
                 )
                 AND EXISTS (
                   SELECT 1 FROM mta_sts_policy
                   WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                     AND published_at = ?
                 )
               UNION ALL
               SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
               WHERE changes() = 1
                 AND NOT (
                   EXISTS (
                     SELECT 1 FROM monitored_domain
                     WHERE tenant_id = ? AND domain = ? AND is_active = 1
                   )
                   AND EXISTS (
                     SELECT 1 FROM mta_sts_policy
                     WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                       AND published_at = ?
                   )
                 )`,
            )
            .bind(
              replacement.tenantId,
              next.domain,
              next.policyId,
              next.mode,
              nextMx,
              next.maxAge,
              next.body,
              replacement.createdAt,
              replacement.tenantId,
              next.domain,
              replacement.tenantId,
              next.domain,
              next.policyId,
              pending,
              replacement.tenantId,
              next.domain,
              replacement.tenantId,
              next.domain,
              next.policyId,
              pending,
            ),
        ]);
        const currentChanges = resultChanges(results[0]);
        const historyChanges = resultChanges(results[1]);
        if (currentChanges === 1 && historyChanges === 1) return "refreshed";
        if (currentChanges === 0 && historyChanges === 0) return "conflict";
        throw new Error("MTA-STS policy refresh was not atomic");
      } catch (error) {
        if (isUniqueConstraintError(error)) return "conflict";
        throw error;
      }
    },

    async confirmInitialPublished(expected, publishedAt) {
      const { tenantId, document } = expected.version;
      const pending = pendingMarker(document.policyId);
      const mxPatterns = JSON.stringify(document.mxPatterns);
      const results = await database.batch([
        database
          .prepare(
            `UPDATE mta_sts_policy
             SET published_at = ?
             WHERE tenant_id = ? AND domain = ? AND policy_id = ?
               AND mode = ? AND mx_patterns = ? AND max_age = ?
               AND published_at = ?
               AND EXISTS (
                 SELECT 1 FROM monitored_domain
                 WHERE tenant_id = ? AND domain = ? AND is_active = 1
               )`,
          )
          .bind(
            publishedAt,
            tenantId,
            document.domain,
            document.policyId,
            document.mode,
            mxPatterns,
            document.maxAge,
            pending,
            tenantId,
            document.domain,
          ),
        database
          .prepare(
            `UPDATE mta_sts_policy_version
             SET published_at = ?
             WHERE tenant_id = ? AND domain = ? AND policy_id = ?
               AND mode = ? AND mx_patterns = ? AND max_age = ? AND body = ?
               AND created_at = ? AND published_at IS NULL
               AND changes() = 1
               AND EXISTS (
                 SELECT 1 FROM mta_sts_policy
                 WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                   AND published_at = ?
               )`,
          )
          .bind(
            publishedAt,
            tenantId,
            document.domain,
            document.policyId,
            document.mode,
            mxPatterns,
            document.maxAge,
            document.body,
            expected.version.createdAt,
            tenantId,
            document.domain,
            document.policyId,
            publishedAt,
          ),
        database
          .prepare(
            `INSERT INTO mta_sts_policy_version
               (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
                created_at, published_at)
             SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
             WHERE EXISTS (
               SELECT 1 FROM mta_sts_policy
               WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                 AND published_at = ?
             )
               AND NOT EXISTS (
                 SELECT 1 FROM mta_sts_policy_version
                 WHERE tenant_id = ? AND domain = ? AND policy_id = ?
                   AND published_at = ?
               )`,
          )
          .bind(
            tenantId,
            document.domain,
            document.policyId,
            publishedAt,
            tenantId,
            document.domain,
            document.policyId,
            publishedAt,
          ),
      ]);
      const currentChanges = resultChanges(results[0]);
      const historyChanges = resultChanges(results[1]);
      if (currentChanges === 1 && historyChanges === 1) return "confirmed";
      if (currentChanges === 0 && historyChanges === 0) return "conflict";
      throw new Error("MTA-STS publication confirmation was not atomic");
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
          .bind(publishedAt, tenantId, domain, policyId, tenantId, domain, policyId, publishedAt),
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
        .bind(removingMarker(policyId), tenantId, domain, policyId, removingMarker(policyId))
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
  database: Pick<D1Database, "prepare">,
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
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

function resultChanges(result: unknown): number {
  if (
    typeof result !== "object" ||
    result === null ||
    !("meta" in result) ||
    typeof result.meta !== "object" ||
    result.meta === null ||
    !("changes" in result.meta) ||
    typeof result.meta.changes !== "number"
  ) {
    return 0;
  }
  return result.meta.changes;
}

function decodeCurrentDocument(row: MtaStsCurrentRow): MtaStsPolicyDocument | null {
  if (
    row.tenant_id === "" ||
    row.domain === "" ||
    !validPolicyId(row.policy_id) ||
    !validMode(row.mode) ||
    !Number.isSafeInteger(row.max_age) ||
    row.max_age < 0 ||
    row.max_age > 31_557_600
  ) {
    return null;
  }
  const mxPatterns = parseMxPatterns(row.mx_patterns);
  if (mxPatterns === null) return null;
  if (row.mode === "none" ? mxPatterns.length !== 0 : mxPatterns.length === 0) return null;
  return {
    domain: row.domain,
    policyId: row.policy_id,
    mode: row.mode,
    mxPatterns,
    maxAge: row.max_age,
    body: "",
  };
}

function parseMxPatterns(value: string): readonly string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((item) => typeof item !== "string" || !validMxPattern(item))
  ) {
    return null;
  }
  return parsed;
}

function validPublicationMarker(row: MtaStsCurrentRow): boolean {
  if (typeof row.published_at !== "string" || row.published_at === "") return false;
  return (
    row.published_at === pendingMarker(row.policy_id) ||
    row.published_at === removingMarker(row.policy_id) ||
    (!row.published_at.startsWith("pending:") &&
      !row.published_at.startsWith("removing:") &&
      validTimestamp(row.published_at))
  );
}

function historyPublicationMatches(
  current: MtaStsCurrentRow,
  version: MtaStsPolicyVersion,
): boolean {
  if (current.published_at === pendingMarker(current.policy_id)) {
    return version.publishedAt === null;
  }
  if (current.published_at === removingMarker(current.policy_id)) {
    return typeof version.publishedAt === "string" && version.publishedAt !== "";
  }
  return version.publishedAt === current.published_at;
}

function sameCurrentDocument(left: MtaStsPolicyDocument, right: MtaStsPolicyDocument): boolean {
  return (
    left.domain === right.domain &&
    left.policyId === right.policyId &&
    left.mode === right.mode &&
    left.maxAge === right.maxAge &&
    left.mxPatterns.length === right.mxPatterns.length &&
    left.mxPatterns.every((pattern, index) => pattern === right.mxPatterns[index])
  );
}

function validVersionTimestamps(version: MtaStsPolicyVersion): boolean {
  return (
    validTimestamp(version.createdAt) &&
    (version.publishedAt === null || validTimestamp(version.publishedAt))
  );
}

function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function validPolicyId(value: string): boolean {
  return /^[A-Za-z0-9]{1,32}$/.test(value);
}

function validMxPattern(value: string): boolean {
  const prefix = value.slice(0, 2);
  const name = prefix === "*." ? value.slice(2) : value;
  return (
    name.length >= 1 &&
    name.length <= 253 &&
    name
      .split(".")
      .every(
        (label) =>
          label.length >= 1 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
  );
}

function decodeVersion(row: MtaStsVersionRow | null): MtaStsPolicyVersion | null {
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
  if (!Array.isArray(mxPatterns) || mxPatterns.some((item) => typeof item !== "string")) {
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
  return value === "none" || value === "testing" || value === "enforce";
}
