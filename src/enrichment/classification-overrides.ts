import {
  classifySource,
  type SourceClassification,
  type SourceClassificationAssessment,
  type SourceClassificationInput,
} from '../features/sources/model';
import type {
  SourceBatchResult,
  SourceDatabase,
  SourceQuery,
} from '../features/sources/repository';
import {
  classificationOverrideFromTags,
  parseSourceDecisionTags,
  replaceClassificationOverrideTag,
} from './classification-tags';

export { replaceClassificationOverrideTag } from './classification-tags';

interface StoredDecisionRow {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly decision: string;
  readonly tags: string;
  readonly note: string | null;
  readonly muted_until: string | null;
  readonly forwarding_verdict: string | null;
  readonly decided_at: string;
  readonly decided_by: string;
}

export interface SourceClassificationOverrideWrite {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly classification: SourceClassification | null;
  readonly decidedAt: string;
  readonly decidedBy: string;
}

export interface SourceClassificationOverrideRepository {
  load(
    tenantId: string,
    sourceIp: string,
  ): Promise<SourceClassification | null>;
  save(write: SourceClassificationOverrideWrite): Promise<void>;
}

/**
 * Uses the existing tenant-scoped source_decision row. The override is stored
 * as one reserved tag, so migration 0017 remains unused; unrelated operator
 * tags and the existing decision/forwarding fields are retained.
 */
export function createSourceClassificationOverrideRepository(
  database: SourceDatabase,
): SourceClassificationOverrideRepository {
  return {
    async load(tenantId, sourceIp) {
      const row = await loadDecision(database, tenantId, sourceIp);
      return row === null
        ? null
        : classificationOverrideFromTags(parseSourceDecisionTags(row.tags));
    },

    async save(write) {
      const tenantId = requiredText(write.tenantId, 'tenant');
      const sourceIp = requiredText(write.sourceIp, 'source address');
      const decidedAt = canonicalTimestamp(write.decidedAt);
      const decidedBy = requiredText(write.decidedBy, 'decision identity');
      if (database.batch === undefined) {
        throw new Error(
          'Source classification override storage requires atomic batch support.',
        );
      }

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await loadDecision(database, tenantId, sourceIp);
        if (current === null) {
          const source = await database.first<{ readonly tenant_id: string }>({
            sql: 'SELECT tenant_id FROM source WHERE tenant_id = ? AND ip = ?',
            params: [tenantId, sourceIp],
          });
          if (source === null) {
            throw new Error(
              'Source classification override target is missing.',
            );
          }
          assertTenant(source.tenant_id, tenantId);
        }

        const beforeTags =
          current === null ? [] : parseSourceDecisionTags(current.tags);
        const afterTags = replaceClassificationOverrideTag(
          beforeTags,
          write.classification,
        );
        if (
          current === null &&
          write.classification === null &&
          beforeTags.length === 0
        ) {
          return;
        }
        if (current !== null && arraysEqual(beforeTags, afterTags)) {
          return;
        }
        const results = await database.batch(
          overrideQueries({
            tenantId,
            sourceIp,
            current,
            beforeTags,
            afterTags,
            decidedAt,
            decidedBy,
          }),
        );
        if (committed(results)) return;
      }
      throw new Error(
        'Source classification override changed concurrently; retry the request.',
      );
    },
  };
}

/** Production adapter over a Cloudflare D1 binding. */
export function createD1SourceClassificationOverrideRepository(
  database: D1Database,
): SourceClassificationOverrideRepository {
  return createSourceClassificationOverrideRepository({
    async first<T>(query: SourceQuery): Promise<T | null> {
      return database
        .prepare(query.sql)
        .bind(...query.params)
        .first<T>();
    },
    async all<T>(query: SourceQuery): Promise<readonly T[]> {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<T>();
      return result.results;
    },
    async run(query: SourceQuery): Promise<void> {
      await database
        .prepare(query.sql)
        .bind(...query.params)
        .run();
    },
    async batch(
      queries: readonly SourceQuery[],
    ): Promise<readonly SourceBatchResult[]> {
      const results = await database.batch(
        queries.map((query) =>
          database.prepare(query.sql).bind(...query.params),
        ),
      );
      return results.map((result) => ({ changes: result.meta.changes }));
    },
  });
}

export async function classifySourceWithPersistedOverride(
  repository: SourceClassificationOverrideRepository,
  tenantId: string,
  sourceIp: string,
  input: Omit<SourceClassificationInput, 'operatorOverride'>,
): Promise<SourceClassificationAssessment> {
  const operatorOverride = await repository.load(tenantId, sourceIp);
  return classifySource({ ...input, operatorOverride });
}

async function loadDecision(
  database: SourceDatabase,
  tenantIdInput: string,
  sourceIpInput: string,
): Promise<StoredDecisionRow | null> {
  const tenantId = requiredText(tenantIdInput, 'tenant');
  const sourceIp = requiredText(sourceIpInput, 'source address');
  const row = await database.first<StoredDecisionRow>({
    sql: `
      SELECT tenant_id, source_ip, decision, tags, note, muted_until,
             forwarding_verdict, decided_at, decided_by
      FROM source_decision
      WHERE tenant_id = ? AND source_ip = ?
    `,
    params: [tenantId, sourceIp],
  });
  if (row !== null) assertTenant(row.tenant_id, tenantId);
  return row;
}

function overrideQueries(input: {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly current: StoredDecisionRow | null;
  readonly beforeTags: readonly string[];
  readonly afterTags: readonly string[];
  readonly decidedAt: string;
  readonly decidedBy: string;
}): readonly [SourceQuery, SourceQuery] {
  const nextTags = JSON.stringify(input.afterTags);
  const previousTags = new Set(input.beforeTags);
  const nextTagSet = new Set(input.afterTags);
  const tagsAdded = input.afterTags.filter((tag) => !previousTags.has(tag));
  const tagsRemoved = input.beforeTags.filter((tag) => !nextTagSet.has(tag));
  const audit: SourceQuery =
    input.current === null
      ? {
          sql: `
            INSERT INTO source_decision_history (
              tenant_id, source_ip, at, by_identity, from_decision, to_decision,
              tags_added, tags_removed, note_changed, muted_until,
              forwarding_verdict
            )
            SELECT ?, ?, ?, ?, 'unreviewed', 'unreviewed', ?, ?, 0, NULL, NULL
            WHERE EXISTS (
              SELECT 1 FROM source WHERE tenant_id = ? AND ip = ?
            ) AND NOT EXISTS (
              SELECT 1 FROM source_decision
              WHERE tenant_id = ? AND source_ip = ?
            )
          `,
          params: [
            input.tenantId,
            input.sourceIp,
            input.decidedAt,
            input.decidedBy,
            JSON.stringify(tagsAdded),
            JSON.stringify(tagsRemoved),
            input.tenantId,
            input.sourceIp,
            input.tenantId,
            input.sourceIp,
          ],
        }
      : {
          sql: `
            INSERT INTO source_decision_history (
              tenant_id, source_ip, at, by_identity, from_decision, to_decision,
              tags_added, tags_removed, note_changed, muted_until,
              forwarding_verdict
            )
            SELECT tenant_id, source_ip, ?, ?, decision, decision, ?, ?, 0,
                   muted_until, forwarding_verdict
            FROM source_decision
            WHERE tenant_id = ? AND source_ip = ?
              AND decision = ? AND tags = ? AND note IS ? AND muted_until IS ?
              AND forwarding_verdict IS ? AND decided_at = ? AND decided_by = ?
          `,
          params: [
            input.decidedAt,
            input.decidedBy,
            JSON.stringify(tagsAdded),
            JSON.stringify(tagsRemoved),
            input.tenantId,
            input.sourceIp,
            input.current.decision,
            input.current.tags,
            input.current.note,
            input.current.muted_until,
            input.current.forwarding_verdict,
            input.current.decided_at,
            input.current.decided_by,
          ],
        };
  const write: SourceQuery =
    input.current === null
      ? {
          sql: `
            INSERT INTO source_decision (
              tenant_id, source_ip, decision, tags, note, muted_until,
              forwarding_verdict, decided_at, decided_by
            ) VALUES (?, ?, 'unreviewed', ?, NULL, NULL, NULL, ?, ?)
            ON CONFLICT (tenant_id, source_ip) DO NOTHING
          `,
          params: [
            input.tenantId,
            input.sourceIp,
            nextTags,
            input.decidedAt,
            input.decidedBy,
          ],
        }
      : {
          sql: `
            UPDATE source_decision
            SET tags = ?, decided_at = ?, decided_by = ?
            WHERE tenant_id = ? AND source_ip = ?
              AND decision = ? AND tags = ? AND note IS ? AND muted_until IS ?
              AND forwarding_verdict IS ? AND decided_at = ? AND decided_by = ?
          `,
          params: [
            nextTags,
            input.decidedAt,
            input.decidedBy,
            input.tenantId,
            input.sourceIp,
            input.current.decision,
            input.current.tags,
            input.current.note,
            input.current.muted_until,
            input.current.forwarding_verdict,
            input.current.decided_at,
            input.current.decided_by,
          ],
        };
  return [audit, write];
}

function committed(results: readonly SourceBatchResult[]): boolean {
  return results[0]?.changes === 1 && results[1]?.changes === 1;
}

function arraysEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function assertTenant(actual: string, expected: string): void {
  if (actual !== expected) {
    throw new Error(
      'Source classification override crossed a tenant boundary.',
    );
  }
}

function canonicalTimestamp(value: string): string {
  const normalized = value.trim();
  const parsed = new Date(normalized);
  if (normalized === '' || Number.isNaN(parsed.getTime())) {
    throw new Error('Source classification override timestamp is invalid.');
  }
  return parsed.toISOString();
}

function requiredText(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized === '') {
    throw new Error(`Source classification override ${name} is required.`);
  }
  return normalized;
}
