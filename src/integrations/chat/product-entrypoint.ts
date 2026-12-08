import { WorkerEntrypoint } from "cloudflare:workers";

import { createAuditRecorder, createD1AuditStore } from "../../audit/recorder";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import {
  createD1ManagedRecordRepository,
  createManagedRecordService,
} from "../../dns/managed-records";
import {
  createD1PendingChangeStore,
  createPendingChangeService,
  type PendingChangeService,
  type PendingChangeWorkflowBinding,
} from "../../features/pending-changes";
import { pendingChangeDecisionCapability } from "./pending-changes";
import type { ChatProductCapabilities, ChatProductResult } from "./types";

interface ChatProductEnvironment {
  readonly DB?: D1Database;
  readonly PENDING_CHANGES_WORKFLOW?: PendingChangeWorkflowBinding;
}

interface ChatProductProps {
  readonly tenantId?: string;
}

interface PostureRow {
  readonly tenant_id: unknown;
  readonly domain: unknown;
  readonly score: unknown;
  readonly grade: unknown;
  readonly outcome: unknown;
  readonly finished_at: unknown;
  readonly latest_attempt_failed_at: unknown;
}

interface AcknowledgementRow {
  readonly tenant_id: unknown;
  readonly alert_event_id: unknown;
  readonly acknowledged_at: unknown;
  readonly acknowledged_by: unknown;
}

/**
 * Private, tenant-fixed application capability for the public callback Worker.
 * The default HTTP handler remains closed; only named service-binding RPC is useful.
 */
export default class ChatProductEntrypoint extends WorkerEntrypoint<
  ChatProductEnvironment,
  ChatProductProps
> {
  fetch(): Response {
    return new Response(null, { status: 404 });
  }

  queryPosture(
    input: Parameters<ChatProductCapabilities["queryPosture"]>[0],
  ): Promise<ChatProductResult> {
    return this.invoke((product) => product.queryPosture(input));
  }

  acknowledgeAlert(
    input: Parameters<ChatProductCapabilities["acknowledgeAlert"]>[0],
  ): Promise<ChatProductResult> {
    return this.invoke((product) => product.acknowledgeAlert(input));
  }

  decidePendingChange(
    input: Parameters<ChatProductCapabilities["decidePendingChange"]>[0],
  ): Promise<ChatProductResult> {
    return this.invoke((product) => product.decidePendingChange(input));
  }

  private async invoke(
    operation: (product: ChatProductCapabilities) => Promise<ChatProductResult>,
  ): Promise<ChatProductResult> {
    const database = this.env.DB;
    const tenantId = normalizedText(this.ctx.props.tenantId, 128);
    if (database === undefined || tenantId === null) return { status: "unavailable" };
    try {
      const pendingChanges = pendingChangesFor(
        database,
        tenantId,
        this.env.PENDING_CHANGES_WORKFLOW,
      );
      return await operation(
        createD1ChatProductCapabilities({
          database,
          tenantId,
          ...(pendingChanges === undefined ? {} : { pendingChanges }),
        }),
      );
    } catch {
      return { status: "unavailable" };
    }
  }
}

export function createD1ChatProductCapabilities(input: {
  readonly database: TenantDatabase;
  readonly tenantId: string;
  readonly pendingChanges?: Pick<PendingChangeService, "approve" | "decline">;
  readonly now?: () => Date;
}): ChatProductCapabilities {
  const tenantId = requiredText(input.tenantId, 128, "chat product tenant");
  const now = input.now ?? (() => new Date());
  const decide =
    input.pendingChanges === undefined
      ? async (): Promise<ChatProductResult> => ({ status: "unavailable" })
      : pendingChangeDecisionCapability(input.pendingChanges);
  return {
    async queryPosture(request) {
      if (!sameTenant(request.tenantId, tenantId)) return { status: "not-found" };
      const policyDomain = normalizedDomain(request.policyDomain);
      if (policyDomain === null) return { status: "not-found" };
      const row = (await prepareTenantScoped(
        input.database,
        tenantId,
        `SELECT
           monitored_domain.tenant_id, monitored_domain.domain, scored.score, scored.grade,
           CASE WHEN scored.id IS NULL THEN attempt.outcome ELSE scored.outcome END AS outcome,
           COALESCE(scored.finished_at, attempt.finished_at) AS finished_at,
           CASE WHEN attempt.outcome = 'failed' THEN COALESCE(attempt.finished_at, attempt.started_at) END AS latest_attempt_failed_at
         FROM monitored_domain
         INNER JOIN assessment_run AS attempt
           ON attempt.id = (
             SELECT candidate.id FROM assessment_run AS candidate
             WHERE candidate.tenant_id = monitored_domain.tenant_id
               AND candidate.domain = monitored_domain.domain
             ORDER BY COALESCE(candidate.finished_at, candidate.started_at) DESC, candidate.id DESC
             LIMIT 1
           ) AND attempt.tenant_id = monitored_domain.tenant_id
         LEFT JOIN assessment_run AS scored
           ON scored.id = (
             SELECT candidate.id FROM assessment_run AS candidate
             WHERE candidate.tenant_id = monitored_domain.tenant_id
               AND candidate.domain = monitored_domain.domain
               AND candidate.finished_at IS NOT NULL AND candidate.score IS NOT NULL
               AND (candidate.outcome IN ('complete', 'partial') OR candidate.outcome IS NULL)
             ORDER BY candidate.finished_at DESC, candidate.id DESC
             LIMIT 1
           ) AND scored.tenant_id = monitored_domain.tenant_id
         WHERE monitored_domain.tenant_id = ? AND monitored_domain.domain = ? AND monitored_domain.is_active = 1`,
        [policyDomain],
      ).first()) as PostureRow | null;
      return row === null ? { status: "not-found" } : postureResult(row, tenantId, policyDomain);
    },

    async acknowledgeAlert(request) {
      if (!sameTenant(request.tenantId, tenantId) || !/^[1-9]\d{0,15}$/u.test(request.alertId)) {
        return { status: "not-found" };
      }
      const actor = normalizedText(request.actor, 512);
      const acknowledgedAt = exactTimestamp(now());
      if (actor === null || acknowledgedAt === null) return { status: "unavailable" };
      const inserted = await prepareTenantScoped(
        input.database,
        tenantId,
        `INSERT INTO alert_event_acknowledgement
           (tenant_id, alert_event_id, acknowledged_at, acknowledged_by)
         SELECT ?, id, ?, ?
         FROM alert_event
         WHERE tenant_id = ? AND id = ?
         ON CONFLICT (tenant_id, alert_event_id) DO NOTHING`,
        [acknowledgedAt, actor, tenantId, request.alertId],
      ).run();
      const row = (await prepareTenantScoped(
        input.database,
        tenantId,
        `SELECT tenant_id, alert_event_id, acknowledged_at, acknowledged_by
         FROM alert_event_acknowledgement
         WHERE tenant_id = ? AND alert_event_id = ?`,
        [request.alertId],
      ).first()) as AcknowledgementRow | null;
      if (row === null) return { status: "not-found" };
      return acknowledgementResult(row, tenantId, request.alertId, changedRows(inserted) === 1);
    },

    async decidePendingChange(request) {
      if (!sameTenant(request.tenantId, tenantId)) return { status: "not-found" };
      const result = await decide(request);
      return result.status !== "ok"
        ? result
        : {
            status: "ok",
            detail: {
              kind: "pending-change-decision",
              changeId: request.changeId,
              decision: request.decision,
            },
          };
    },
  };
}

function pendingChangesFor(
  database: D1Database,
  tenantId: string,
  workflow: PendingChangeWorkflowBinding | undefined,
): PendingChangeService | undefined {
  if (workflow === undefined) return undefined;
  return createPendingChangeService({
    store: createD1PendingChangeStore(database),
    managedRecords: createManagedRecordService(createD1ManagedRecordRepository(database), []),
    audit: createAuditRecorder({ tenantId, audit: createD1AuditStore(database) }),
    workflow,
  });
}

function postureResult(row: PostureRow, tenantId: string, policyDomain: string): ChatProductResult {
  if (row.tenant_id !== tenantId || row.domain !== policyDomain) return { status: "unavailable" };
  const score = row.score;
  const grade = row.grade;
  const outcome = row.outcome === null ? "unknown" : row.outcome;
  const finishedAt = row.finished_at;
  const latestAttemptFailedAt = row.latest_attempt_failed_at;
  if (
    (score !== null && (typeof score !== "number" || !Number.isFinite(score))) ||
    (grade !== null && (typeof grade !== "string" || grade.length > 32)) ||
    (outcome !== "complete" &&
      outcome !== "partial" &&
      outcome !== "failed" &&
      outcome !== "unknown") ||
    (finishedAt !== null && (typeof finishedAt !== "string" || finishedAt.length > 64)) ||
    (latestAttemptFailedAt !== null &&
      (typeof latestAttemptFailedAt !== "string" || latestAttemptFailedAt.length > 64))
  ) {
    return { status: "unavailable" };
  }
  return {
    status: "ok",
    detail: {
      kind: "posture",
      policyDomain,
      score,
      grade,
      outcome,
      finishedAt,
      ...(latestAttemptFailedAt === null ? {} : { latestAttemptFailedAt }),
    },
  };
}

function acknowledgementResult(
  row: AcknowledgementRow,
  tenantId: string,
  alertId: string,
  firstAcknowledgement: boolean,
): ChatProductResult {
  const storedAlertId = String(row.alert_event_id);
  const at = normalizedText(row.acknowledged_at, 64);
  const actor = normalizedText(row.acknowledged_by, 512);
  if (row.tenant_id !== tenantId || storedAlertId !== alertId || at === null || actor === null) {
    return { status: "unavailable" };
  }
  return {
    status: "ok",
    detail: {
      kind: "alert-acknowledgement",
      alertId,
      acknowledgedAt: at,
      acknowledgedBy: actor,
      firstAcknowledgement,
    },
  };
}

function sameTenant(candidate: string, fixed: string): boolean {
  return normalizedText(candidate, 128) === fixed;
}

function requiredText(value: unknown, maximum: number, label: string): string {
  const normalized = normalizedText(value, maximum);
  if (normalized === null) throw new Error(`${label} is invalid`);
  return normalized;
}

function normalizedText(value: unknown, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maximum ? normalized : null;
}

function normalizedDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = domain.split(".");
  return domain.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? domain
    : null;
}

function exactTimestamp(value: Date): string | null {
  return Number.isNaN(value.valueOf()) ? null : value.toISOString();
}

function changedRows(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const meta = Reflect.get(value, "meta");
  if (typeof meta !== "object" || meta === null) return 0;
  const changes = Reflect.get(meta, "changes");
  return typeof changes === "number" && Number.isSafeInteger(changes) ? changes : 0;
}
