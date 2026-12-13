import { ulid } from "ulid";

import type { AuditRecorder } from "../../audit/recorder";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { ManagedRecordDriftRow, ManagedRecordService } from "../../dns/managed-records";

export type PendingChangeState =
  "pending" | "approved" | "applying" | "verified" | "declined" | "expired" | "failed";

export interface PendingChange {
  readonly id: string;
  readonly tenantId: string;
  readonly policyDomain: string;
  readonly recordKey: string;
  readonly recordKind: string;
  readonly recordName: string;
  readonly recordType: string;
  readonly currentValues: readonly string[];
  readonly proposedValues: readonly string[];
  readonly evidence: PendingChangeEvidence;
  readonly state: PendingChangeState;
  readonly detectedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly appliedAt: string | null;
  readonly verifiedAt: string | null;
  readonly failureDetail: string | null;
  readonly workflowId: string | null;
}

export interface PendingChangeEvidence {
  readonly previousObservedAt: string;
  readonly currentObservedAt: string;
  readonly heuristic: "managed-record-drift";
}

export interface PendingChangeTransition {
  readonly fromState: PendingChangeState | null;
  readonly toState: PendingChangeState;
  readonly actor: string;
  readonly at: string;
}

export interface PendingChangeStore {
  list(tenantId: string, policyDomain: string | null): Promise<readonly PendingChange[]>;
  create(change: PendingChange): Promise<boolean>;
  get(tenantId: string, id: string): Promise<PendingChange | null>;
  transition(input: {
    readonly tenantId: string;
    readonly id: string;
    readonly from: readonly PendingChangeState[];
    readonly to: PendingChangeState;
    readonly actor: string;
    readonly at: string;
    readonly failureDetail?: string | null;
  }): Promise<PendingChange | null>;
  transitions(tenantId: string, id: string): Promise<readonly PendingChangeTransition[]>;
}

export interface PendingChangeWorkflowBinding {
  create(options: {
    readonly id: string;
    readonly params: PendingChangeWorkflowParams;
  }): Promise<unknown>;
  get(id: string): Promise<{
    sendEvent(event: { readonly type: string; readonly payload: unknown }): Promise<void>;
  }>;
}

export interface PendingChangeWorkflowParams {
  readonly changeId: string;
  readonly tenantId: string;
}

export interface PendingChangeService {
  detect(tenantId: string, policyDomain: string, actor: string): Promise<readonly PendingChange[]>;
  list(tenantId: string, policyDomain: string | null): Promise<readonly PendingChange[]>;
  approve(tenantId: string, id: string, actor: string): Promise<PendingChange | null>;
  decline(tenantId: string, id: string, actor: string): Promise<PendingChange | null>;
  expire(tenantId: string, id: string, now?: Date): Promise<PendingChange | null>;
  applyApproved(tenantId: string, id: string, actor?: string): Promise<PendingChange | null>;
  failApplying(tenantId: string, id: string, detail: string): Promise<PendingChange | null>;
  transitions(tenantId: string, id: string): Promise<readonly PendingChangeTransition[]>;
}

export function createPendingChangeService(options: {
  readonly store: PendingChangeStore;
  readonly managedRecords: ManagedRecordService;
  readonly audit: AuditRecorder;
  readonly workflow?: PendingChangeWorkflowBinding;
  readonly now?: () => Date;
  readonly expiresInMs?: number;
}): PendingChangeService {
  const now = options.now ?? (() => new Date());
  const expiresInMs = options.expiresInMs ?? 7 * 24 * 60 * 60 * 1000;
  return {
    async detect(tenantId, policyDomain, actor) {
      if (options.workflow === undefined) throw new Error("pending change workflow is unavailable");
      const detectedAt = timestamp(now());
      const expiresAt = timestamp(new Date(now().valueOf() + expiresInMs));
      const records = await options.managedRecords.list(tenantId, policyDomain);
      const changes: PendingChange[] = [];
      for (const record of records) {
        const candidate = heuristicCandidate(record);
        if (candidate === null) continue;
        const change: PendingChange = {
          id: ulid(),
          tenantId,
          policyDomain,
          recordKey: record.recordKey,
          recordKind: record.recordKind,
          recordName: record.recordName,
          recordType: record.recordType,
          currentValues: [...record.current.values],
          proposedValues: [candidate],
          evidence: {
            previousObservedAt: record.previous.observedAt,
            currentObservedAt: record.current.observedAt,
            heuristic: "managed-record-drift",
          },
          state: "pending",
          detectedAt,
          expiresAt,
          decidedAt: null,
          decidedBy: null,
          appliedAt: null,
          verifiedAt: null,
          failureDetail: null,
          workflowId: ulid(),
        };
        if (!(await options.store.create(change))) continue;
        await auditTransition(options.audit, change, null, "pending", actor, detectedAt);
        if (change.workflowId !== null) {
          try {
            await options.workflow.create({
              id: change.workflowId,
              params: { changeId: change.id, tenantId },
            });
          } catch (error) {
            const failed = await options.store.transition({
              tenantId,
              id: change.id,
              from: ["pending"],
              to: "failed",
              actor: "system",
              at: detectedAt,
              failureDetail: "workflow-start-failed",
            });
            if (failed !== null)
              await auditTransition(
                options.audit,
                failed,
                "pending",
                "failed",
                "system",
                detectedAt,
              );
            throw error;
          }
        }
        changes.push(change);
      }
      return Object.freeze(changes);
    },
    list: (tenantId, policyDomain) => options.store.list(tenantId, policyDomain),
    async approve(tenantId, id, actor) {
      if (options.workflow === undefined) throw new Error("pending change workflow is unavailable");
      const current = await options.store.get(tenantId, id);
      const transition =
        current?.state === "approved"
          ? current
          : await options.store.transition({
              tenantId,
              id,
              from: ["pending"],
              to: "approved",
              actor,
              at: timestamp(now()),
            });
      if (transition === null || transition.state !== "approved") return null;
      if (current?.state !== "approved")
        await auditTransition(
          options.audit,
          transition,
          "pending",
          "approved",
          actor,
          transition.decidedAt ?? transition.detectedAt,
        );
      if (transition.workflowId === null) throw new Error("pending change workflow is unavailable");
      try {
        await options.workflow.get(transition.workflowId).then((instance) =>
          instance.sendEvent({
            type: "decision",
            payload: { changeId: id, decision: "approved" },
          }),
        );
      } catch (error) {
        const at = timestamp(now());
        await auditFailure(options.audit, transition, actor, at, "decision-event-delivery-failed");
        throw error;
      }
      return transition;
    },
    async decline(tenantId, id, actor) {
      if (options.workflow === undefined) throw new Error("pending change workflow is unavailable");
      const at = timestamp(now());
      const transition = await options.store.transition({
        tenantId,
        id,
        from: ["pending"],
        to: "declined",
        actor,
        at,
      });
      if (transition !== null) {
        await auditTransition(options.audit, transition, "pending", "declined", actor, at);
        if (transition.workflowId !== null) {
          try {
            await options.workflow.get(transition.workflowId).then((instance) =>
              instance.sendEvent({
                type: "decision",
                payload: { changeId: id, decision: "declined" },
              }),
            );
          } catch {
            // Best-effort wakeup so the workflow terminates promptly; D1 already records declined.
          }
        }
      }
      return transition;
    },
    async expire(tenantId, id, at = now()) {
      const change = await options.store.get(tenantId, id);
      if (change === null || change.state !== "pending" || change.expiresAt > timestamp(at))
        return null;
      const expired = await options.store.transition({
        tenantId,
        id,
        from: ["pending"],
        to: "expired",
        actor: "system",
        at: timestamp(at),
      });
      if (expired !== null)
        await auditTransition(
          options.audit,
          expired,
          "pending",
          "expired",
          "system",
          timestamp(at),
        );
      return expired;
    },
    async applyApproved(tenantId, id, actor = "workflow") {
      const applyingAt = timestamp(now());
      const current = await options.store.get(tenantId, id);
      const applying =
        current?.state === "applying"
          ? current
          : await options.store.transition({
              tenantId,
              id,
              from: ["approved"],
              to: "applying",
              actor,
              at: applyingAt,
            });
      if (applying === null || applying.state !== "applying") return null;
      if (current?.state !== "applying")
        await auditTransition(options.audit, applying, "approved", "applying", actor, applyingAt);
      try {
        const result = await options.managedRecords.apply({
          tenantId,
          domain: applying.policyDomain,
          recordKey: applying.recordKey,
          expectedCurrentValues: applying.currentValues,
          proposedValues: applying.proposedValues,
          actor,
          at: applying.appliedAt ?? applyingAt,
          operationId: applying.id,
        });
        if (!sameValues(result.observedValues, applying.proposedValues))
          throw new Error("managed record verification did not match the approved proposal");
        const at = timestamp(now());
        const complete = await options.store.transition({
          tenantId,
          id,
          from: ["applying"],
          to: "verified",
          actor,
          at,
        });
        if (complete === null) throw new Error("pending change verification transition was lost");
        await auditTransition(options.audit, complete, "applying", "verified", actor, at);
        return complete;
      } catch (error) {
        const at = timestamp(now());
        await auditFailure(
          options.audit,
          applying,
          actor,
          at,
          error instanceof Error ? error.message : "managed-record-apply-failed",
        );
        throw error;
      }
    },
    async failApplying(tenantId, id, detail) {
      const at = timestamp(now());
      const failed = await options.store.transition({
        tenantId,
        id,
        from: ["applying"],
        to: "failed",
        actor: "system",
        at,
        failureDetail: detail,
      });
      if (failed !== null)
        await auditTransition(options.audit, failed, "applying", "failed", "system", at);
      return failed;
    },
    transitions: (tenantId, id) => options.store.transitions(tenantId, id),
  };
}

export function createD1PendingChangeStore(database: TenantDatabase): PendingChangeStore {
  return {
    async list(tenantId, policyDomain) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT * FROM pending_change WHERE tenant_id = ?${policyDomain === null ? "" : " AND policy_domain = ?"} ORDER BY detected_at DESC, id DESC`,
        policyDomain === null ? [] : [policyDomain],
      ).all();
      return result.results.map((row) => changeFromRow(row, tenantId));
    },
    async create(change) {
      try {
        const insert = prepareTenantScoped(
          database,
          changeTenant(change),
          `INSERT INTO pending_change (tenant_id, id, policy_domain, record_key, record_kind, record_name, record_type, current_values_json, proposed_values_json, evidence_json, state, detected_at, expires_at, workflow_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            change.id,
            change.policyDomain,
            change.recordKey,
            change.recordKind,
            change.recordName,
            change.recordType,
            JSON.stringify(change.currentValues),
            JSON.stringify(change.proposedValues),
            JSON.stringify(change.evidence),
            change.state,
            change.detectedAt,
            change.expiresAt,
            change.workflowId,
          ],
        );
        const initialTransition = transitionStatement(
          database,
          changeTenant(change),
          change.id,
          null,
          "pending",
          "detector",
          change.detectedAt,
        );
        if (database.batch === undefined) {
          await insert.run();
          await initialTransition.run();
        } else {
          await database.batch([insert, initialTransition]);
        }
        return true;
      } catch {
        return false;
      }
    },
    async get(tenantId, id) {
      const row = await prepareTenantScoped(
        database,
        tenantId,
        "SELECT * FROM pending_change WHERE tenant_id = ? AND id = ?",
        [id],
      ).first();
      return row === null ? null : changeFromRow(row, tenantId);
    },
    async transition(input) {
      const current = await this.get(input.tenantId, input.id);
      if (current === null || !input.from.includes(current.state)) return null;
      const result = await prepareTenantScoped(
        database,
        input.tenantId,
        `UPDATE pending_change SET state = ?2, decided_at = CASE WHEN ?3 IN ('approved', 'declined') THEN ?4 ELSE decided_at END, decided_by = CASE WHEN ?5 IN ('approved', 'declined') THEN ?6 ELSE decided_by END, applied_at = CASE WHEN ?7 = 'applying' THEN ?8 ELSE applied_at END, verified_at = CASE WHEN ?9 = 'verified' THEN ?10 ELSE verified_at END, failure_detail = CASE WHEN ?11 = 'failed' THEN ?12 ELSE failure_detail END WHERE tenant_id = ?1 AND id = ?13 AND state = ?14`,
        [
          input.to,
          input.to,
          input.at,
          input.to,
          input.actor,
          input.to,
          input.at,
          input.to,
          input.at,
          input.to,
          input.failureDetail ?? null,
          input.id,
          current.state,
        ],
      ).run();
      if (
        typeof result !== "object" ||
        result === null ||
        typeof (result as { readonly meta?: { readonly changes?: unknown } }).meta?.changes !==
          "number" ||
        (result as { readonly meta: { readonly changes: number } }).meta.changes !== 1
      )
        return null;
      await transitionInsert(
        database,
        input.tenantId,
        input.id,
        current.state,
        input.to,
        input.actor,
        input.at,
      );
      return this.get(input.tenantId, input.id);
    },
    async transitions(tenantId, id) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        "SELECT tenant_id, from_state, to_state, actor, occurred_at FROM pending_change_transition WHERE tenant_id = ? AND change_id = ? ORDER BY id",
        [id],
      ).all();
      return result.results.map((row) => transitionFromRow(row, tenantId));
    },
  };
}

async function transitionInsert(
  database: TenantDatabase,
  tenantId: string,
  id: string,
  from: PendingChangeState | null,
  to: PendingChangeState,
  actor: string,
  at: string,
): Promise<void> {
  await transitionStatement(database, tenantId, id, from, to, actor, at).run();
}

function transitionStatement(
  database: TenantDatabase,
  tenantId: string,
  id: string,
  from: PendingChangeState | null,
  to: PendingChangeState,
  actor: string,
  at: string,
) {
  return prepareTenantScoped(
    database,
    tenantId,
    "INSERT INTO pending_change_transition (tenant_id, change_id, from_state, to_state, actor, detail_json, occurred_at) VALUES (?, ?, ?, ?, ?, '{}', ?)",
    [id, from, to, actor, at],
  );
}
function changeTenant(change: PendingChange): string {
  return change.tenantId;
}
function heuristicCandidate(record: ManagedRecordDriftRow): string | null {
  return record.management === "managed" &&
    record.restore.available &&
    record.restore.value !== null &&
    record.current.values.length <= 1
    ? record.restore.value
    : null;
}
function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
function timestamp(value: Date): string {
  const result = value.toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(result))
    throw new Error("invalid pending change timestamp");
  return result;
}
async function auditTransition(
  audit: AuditRecorder,
  change: PendingChange,
  from: PendingChangeState | null,
  to: PendingChangeState,
  actor: string,
  at: string,
): Promise<void> {
  await audit.record({
    actor,
    method: "WORKFLOW",
    routePath: "/api/v1/pending-changes/:changeId",
    pathParams: { changeId: change.id, from: from ?? "none", to },
    outcome: 200,
    at,
  });
}
async function auditFailure(
  audit: AuditRecorder,
  change: PendingChange,
  actor: string,
  at: string,
  failure: string,
): Promise<void> {
  await audit.record({
    actor,
    method: "WORKFLOW",
    routePath: "/api/v1/pending-changes/:changeId",
    pathParams: { changeId: change.id, failure },
    outcome: 500,
    at,
  });
}
function changeFromRow(value: unknown, tenantId: string): PendingChange {
  const row = requiredRow(value, tenantId);
  return {
    id: stringField(row, "id"),
    tenantId,
    policyDomain: stringField(row, "policy_domain"),
    recordKey: stringField(row, "record_key"),
    recordKind: stringField(row, "record_kind"),
    recordName: stringField(row, "record_name"),
    recordType: stringField(row, "record_type"),
    currentValues: stringArray(row.current_values_json),
    proposedValues: stringArray(row.proposed_values_json),
    evidence: evidence(row.evidence_json),
    state: state(row.state),
    detectedAt: stringField(row, "detected_at"),
    expiresAt: stringField(row, "expires_at"),
    decidedAt: nullable(row.decided_at),
    decidedBy: nullable(row.decided_by),
    appliedAt: nullable(row.applied_at),
    verifiedAt: nullable(row.verified_at),
    failureDetail: nullable(row.failure_detail),
    workflowId: nullable(row.workflow_id),
  };
}
function transitionFromRow(value: unknown, tenantId: string): PendingChangeTransition {
  const row = requiredRow(value, tenantId);
  return {
    fromState: row.from_state === null ? null : state(row.from_state),
    toState: state(row.to_state),
    actor: stringField(row, "actor"),
    at: stringField(row, "occurred_at"),
  };
}
function requiredRow(value: unknown, tenantId: string): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (value as Record<string, unknown>).tenant_id !== tenantId
  )
    throw new Error("pending change crossed tenant boundary");
  return value as Record<string, unknown>;
}
function stringField(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value === "") throw new Error("pending change row is invalid");
  return value;
}
function nullable(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("pending change row is invalid");
  return value;
}
function state(value: unknown): PendingChangeState {
  if (
    ["pending", "approved", "applying", "verified", "declined", "expired", "failed"].includes(
      value as string,
    )
  )
    return value as PendingChangeState;
  throw new Error("pending change state is invalid");
}
function stringArray(value: unknown): readonly string[] {
  try {
    const result: unknown = typeof value === "string" ? JSON.parse(value) : null;
    if (!Array.isArray(result) || !result.every((item) => typeof item === "string"))
      throw new Error();
    return result;
  } catch {
    throw new Error("pending change values are invalid");
  }
}
function evidence(value: unknown): PendingChangeEvidence {
  try {
    const result: unknown = typeof value === "string" ? JSON.parse(value) : null;
    if (typeof result !== "object" || result === null || Array.isArray(result)) throw new Error();
    const item = result as Record<string, unknown>;
    if (
      typeof item.previousObservedAt !== "string" ||
      typeof item.currentObservedAt !== "string" ||
      item.heuristic !== "managed-record-drift"
    )
      throw new Error();
    return {
      previousObservedAt: item.previousObservedAt,
      currentObservedAt: item.currentObservedAt,
      heuristic: "managed-record-drift",
    };
  } catch {
    throw new Error("pending change evidence is invalid");
  }
}
