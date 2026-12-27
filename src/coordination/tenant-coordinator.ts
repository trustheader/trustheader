import { DurableObject } from "cloudflare:workers";

import { type AlertWakeSource, alertRulesWokenBy } from "../alerting/rule-catalogue";
import { canonicalDomain } from "../assessment/orchestrator";
import { observeDirectOtlp } from "../observability";
import type {
  ClaimResult,
  CoordinatorFailure,
  EnqueueResult,
  LeaseKind,
  LeaseResult,
  RunOutcome,
  RunState,
} from "../shared/types";
import { ASSESSMENT_D1_BUDGET_MS, assessmentFailureCode } from "./assessment-failure";
import {
  ALERT_EVALUATION_BATCH_KEY,
  createLeaseKindHandlerRegistry,
  type LeaseKindHandlerRegistry,
} from "./handlers";

export const CLAIM_GRACE_MS = 60_000;
export const DAILY_ASSESSMENT_CRON = "0 12 * * *";
export const TWICE_DAILY_ASSESSMENT_CRON = "17 15 * * *";

export function assessmentScheduleDue(value: string | undefined, cron: string): boolean {
  const schedule = value?.trim().toLowerCase() === "twice-daily" ? "twice-daily" : "daily";
  return (
    cron === DAILY_ASSESSMENT_CRON ||
    (schedule === "twice-daily" && cron === TWICE_DAILY_ASSESSMENT_CRON)
  );
}

const LEASE_KINDS: readonly LeaseKind[] = [
  "assessment",
  "alert-evaluation",
  "index-refresh",
  "backfill",
];
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 900_000;
const HANDLER_LEASE_TTL_MS = 30_000;
// A scheduled assessment makes a few hundred DNS lookups. With a cold cache it does not fit in the
// ordinary lease, and a retry arrives after the short-lived negative answers have expired again.
const ASSESSMENT_LEASE_TTL_MS = 120_000;
const HANDLER_DEADLINE_SAFETY_MS = 1_000;
const RETRY_DELAY_BASE_MS = 5_000;
const RETRY_DELAY_MAX_MS = 15 * 60_000;
// Attempts a subject gets between two fresh enqueues (one scheduled cycle) before it is dropped
// from the queue; the next enqueue starts a new budget.
const MAX_SUBJECT_ATTEMPTS = 3;
// Attempts an alert evaluation gets within one wake cycle before it stops retrying.
const MAX_EVALUATION_ATTEMPTS = 3;
// The failure code of a run that a restart of this object cut short.
const INTERRUPTED_RUN_CODE = "run-interrupted";
const MAX_LOGGED_ERROR_MESSAGE_LENGTH = 240;

// When each kind next needs an alarm. A run in progress has no schedule row, so its active record
// stands in for one: if a restart cuts the run short, the alarm comes back when the lease expires.
const WAKE_TIMES = `
  SELECT kind, next_run_at FROM schedule
  UNION ALL
  SELECT running_subject.kind, COALESCE(lease.expires_at, 0)
  FROM running_subject LEFT JOIN lease ON lease.kind = running_subject.kind
  UNION ALL
  SELECT running_kind.kind, COALESCE(lease.expires_at, 0)
  FROM running_kind LEFT JOIN lease ON lease.kind = running_kind.kind`;

type LeaseRow = Record<string, SqlStorageValue> & {
  lease_id: string;
  expires_at: number;
};

type ScheduleRow = Record<string, SqlStorageValue> & {
  kind: LeaseKind;
  next_run_at: number;
};

type RunStateRow = Record<string, SqlStorageValue> & {
  last_started_at: number | null;
  last_finished_at: number | null;
  last_outcome: RunOutcome | null;
  last_error_code: string | null;
  consecutive_failures: number;
  cursor: string | null;
};

type ClaimRow = Record<string, SqlStorageValue> & {
  claim_token: string;
  claimed_at: number;
  confirmed_at: number | null;
  deferred_until: number | null;
};

type SubjectRow = Record<string, SqlStorageValue> & {
  subject: string;
};

type RunningSubjectRow = SubjectRow & {
  started_at: number;
};

type RunningKindRow = Record<string, SqlStorageValue> & {
  started_at: number;
  batch_started_at: number;
};

type KindAttemptRow = Record<string, SqlStorageValue> & {
  attempts: number;
  batch_started_at: number;
};

export class TenantCoordinator extends DurableObject<Cloudflare.ProcessorEnv> {
  readonly #handlers: LeaseKindHandlerRegistry;

  constructor(ctx: DurableObjectState, env: Cloudflare.ProcessorEnv) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS lease (
        kind TEXT PRIMARY KEY,
        lease_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_trigger (
        source TEXT PRIMARY KEY,
        triggered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS schedule (
        kind TEXT PRIMARY KEY,
        next_run_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_state (
        kind TEXT PRIMARY KEY,
        last_started_at INTEGER,
        last_finished_at INTEGER,
        last_outcome TEXT,
        last_error_code TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        cursor TEXT
      );
      CREATE TABLE IF NOT EXISTS event_claim (
        event_key TEXT PRIMARY KEY,
        claim_token TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        confirmed_at INTEGER,
        deferred_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS event_claim_expiry ON event_claim (confirmed_at, claimed_at);
      CREATE TABLE IF NOT EXISTS pending_subject (
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        enqueued_at INTEGER NOT NULL,
        PRIMARY KEY (kind, subject)
      );
      CREATE INDEX IF NOT EXISTS pending_subject_by_kind_enqueued_at
        ON pending_subject (kind, enqueued_at, subject);
      CREATE TABLE IF NOT EXISTS subject_attempt (
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        PRIMARY KEY (kind, subject)
      );
      CREATE TABLE IF NOT EXISTS running_subject (
        kind TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS running_kind (
        kind TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        batch_started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kind_attempt (
        kind TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL,
        batch_started_at INTEGER NOT NULL
      );
    `);
    const columns = this.ctx.storage.sql
      .exec<{ name: string }>("PRAGMA table_info(event_claim)")
      .toArray();
    if (!columns.some((column) => column.name === "deferred_until")) {
      this.ctx.storage.sql.exec("ALTER TABLE event_claim ADD COLUMN deferred_until INTEGER");
    }
    this.#handlers = createLeaseKindHandlerRegistry(this.env, this.ctx.storage);
  }

  acquireLease(kind: LeaseKind, ttlMs: number): Promise<LeaseResult> {
    const now = Date.now();
    const current = this.#lease(kind);
    if (current !== null && current.expires_at > now) {
      return Promise.resolve({
        acquired: false,
        leaseId: null,
        expiresAt: current.expires_at,
      });
    }

    if (current !== null) {
      this.ctx.storage.sql.exec("DELETE FROM lease WHERE kind = ?", kind);
    }
    const leaseId = crypto.randomUUID();
    const expiresAt = now + clampLeaseTtl(Number.isFinite(ttlMs) ? ttlMs : MIN_LEASE_TTL_MS);
    this.ctx.storage.sql.exec(
      "INSERT INTO lease (kind, lease_id, expires_at) VALUES (?, ?, ?)",
      kind,
      leaseId,
      expiresAt,
    );
    return Promise.resolve({ acquired: true, leaseId, expiresAt });
  }

  releaseLease(kind: LeaseKind, leaseId: string): Promise<boolean> {
    const current = this.#lease(kind);
    if (current === null || current.expires_at <= Date.now() || current.lease_id !== leaseId) {
      if (current !== null && current.expires_at <= Date.now()) {
        this.ctx.storage.sql.exec(
          "DELETE FROM lease WHERE kind = ? AND lease_id = ?",
          kind,
          current.lease_id,
        );
      }
      return Promise.resolve(false);
    }
    this.ctx.storage.sql.exec("DELETE FROM lease WHERE kind = ? AND lease_id = ?", kind, leaseId);
    return Promise.resolve(true);
  }

  async scheduleNextRun(
    kind: LeaseKind,
    atEpochMs: number,
    source?: AlertWakeSource,
  ): Promise<void> {
    let scheduledAt = normalizedEpochMs(atEpochMs);
    if (kind === "alert-evaluation" && source) {
      // The cron seals the batch after the final enqueue. A null time means
      // that a subject is still queued or already running under the lease.
      const waiting =
        source === "assessment" &&
        (this.#peekSubject("assessment") !== null ||
          this.#runningSubject("assessment") !== null ||
          (this.#lease("assessment")?.expires_at ?? 0) > Date.now());
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO alert_trigger(source,triggered_at) VALUES (?,?)",
        source,
        waiting ? null : scheduledAt,
      );
      if (waiting) return;
    }
    if (kind === "alert-evaluation")
      scheduledAt = Math.min(scheduledAt, this.#nextRunAt(kind) ?? scheduledAt);
    this.ctx.storage.sql.exec(
      `INSERT INTO schedule (kind, next_run_at) VALUES (?, ?)
       ON CONFLICT (kind) DO UPDATE SET next_run_at = excluded.next_run_at`,
      kind,
      scheduledAt,
    );
    await this.#rearmAlarm();
  }

  claimEvent(key: string, withinMs: number): Promise<ClaimResult> {
    const eventKey = requiredValue(key, "event key");
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `DELETE FROM event_claim WHERE confirmed_at < ?
        OR (confirmed_at IS NULL AND claimed_at <= ? AND (deferred_until IS NULL OR deferred_until <= ?))`,
      now - 30 * 86_400_000,
      now - CLAIM_GRACE_MS,
      now,
    );
    const existing = this.#claim(eventKey);
    if (existing !== null) {
      const suppressedUntil =
        existing.confirmed_at === null
          ? Math.max(existing.claimed_at + CLAIM_GRACE_MS, existing.deferred_until ?? 0)
          : existing.confirmed_at + normalizedWindow(withinMs);
      if (suppressedUntil > now) {
        return Promise.resolve({
          claimed: false,
          claimToken: null,
          suppressedUntil,
        });
      }
    }

    const claimToken = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO event_claim
         (event_key, claim_token, claimed_at, confirmed_at)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT (event_key) DO UPDATE SET
         claim_token = excluded.claim_token,
         claimed_at = excluded.claimed_at,
         confirmed_at = NULL, deferred_until=NULL`,
      eventKey,
      claimToken,
      now,
    );
    return Promise.resolve({
      claimed: true,
      claimToken,
      suppressedUntil: null,
    });
  }

  /** Reserve only the persisted event's token while delivery waits for the rate limit to reset. */
  deferEvent(key: string, claimToken: string, withinMs: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE event_claim SET deferred_until = claimed_at + ?
       WHERE event_key = ? AND claim_token = ? AND confirmed_at IS NULL`,
      normalizedWindow(withinMs),
      key,
      claimToken,
    );
    return Promise.resolve();
  }

  confirmEvent(key: string, claimToken: string): Promise<boolean> {
    const now = Date.now();
    const existing = this.#claim(key);
    if (
      existing?.claim_token !== claimToken ||
      existing.confirmed_at !== null ||
      Math.max(existing.claimed_at + CLAIM_GRACE_MS, existing.deferred_until ?? 0) <= now
    ) {
      return Promise.resolve(false);
    }
    this.ctx.storage.sql.exec(
      `UPDATE event_claim SET confirmed_at = ?, deferred_until=NULL
       WHERE event_key = ? AND claim_token = ? AND confirmed_at IS NULL`,
      now,
      key,
      claimToken,
    );
    return Promise.resolve(true);
  }

  releaseClaim(key: string, claimToken: string): Promise<boolean> {
    const existing = this.#claim(key);
    if (existing?.claim_token !== claimToken || existing.confirmed_at !== null) {
      return Promise.resolve(false);
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM event_claim
       WHERE event_key = ? AND claim_token = ? AND confirmed_at IS NULL`,
      key,
      claimToken,
    );
    return Promise.resolve(true);
  }

  async enqueueSubject(
    kind: LeaseKind,
    subject: string,
    source: "manual" | "scheduled" = "manual",
  ): Promise<EnqueueResult> {
    const pendingSubject = requiredValue(subject, "subject");
    const now = Date.now();
    const state = this.#stateRow(kind);
    const lease = this.#lease(kind);
    if (state?.cursor === pendingSubject && lease !== null && lease.expires_at > now) {
      return { enqueued: false, state: "running", scheduledFor: null };
    }
    const queued = this.ctx.storage.sql
      .exec<{ subject: string }>(
        `SELECT subject FROM pending_subject
         WHERE kind = ? AND subject = ?`,
        kind,
        pendingSubject,
      )
      .toArray()[0];
    if (queued !== undefined) {
      return {
        enqueued: false,
        state: "already-queued",
        scheduledFor: this.#nextRunAt(kind),
      };
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO pending_subject (kind, subject, enqueued_at)
       VALUES (?, ?, ?)`,
      kind,
      pendingSubject,
      now,
    );
    // A manual request seals its own batch. The cron seals only after its final enqueue.
    if (kind === "assessment" && source === "manual") {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO alert_trigger(source, triggered_at) VALUES ('assessment', NULL)",
      );
    }
    this.#clearAttempts(kind, pendingSubject);
    const existing = this.#nextRunAt(kind);
    const scheduledFor = existing !== null && existing <= now ? existing : now;
    if (existing === null || existing > now) {
      this.ctx.storage.sql.exec(
        `INSERT INTO schedule (kind, next_run_at) VALUES (?, ?)
         ON CONFLICT (kind) DO UPDATE SET next_run_at = excluded.next_run_at`,
        kind,
        scheduledFor,
      );
    }
    await this.#rearmAlarm();
    return { enqueued: true, state: "queued", scheduledFor };
  }

  getRunState(kind: LeaseKind): Promise<RunState> {
    const now = Date.now();
    const lease = this.#lease(kind);
    const liveLease = lease !== null && lease.expires_at > now ? lease : null;
    if (lease !== null && liveLease === null) {
      this.ctx.storage.sql.exec("DELETE FROM lease WHERE kind = ?", kind);
    }
    const nextRunAt = this.#nextRunAt(kind);
    const state = this.#stateRow(kind);
    return Promise.resolve({
      kind,
      status: liveLease !== null ? "running" : nextRunAt !== null ? "scheduled" : "idle",
      leaseHolder: liveLease?.lease_id ?? null,
      leaseExpiresAt: liveLease?.expires_at ?? null,
      nextRunAt,
      lastStartedAt: state?.last_started_at ?? null,
      lastFinishedAt: state?.last_finished_at ?? null,
      lastOutcome: state?.last_outcome ?? null,
      lastErrorCode: state?.last_error_code ?? null,
      consecutiveFailures: state?.consecutive_failures ?? 0,
      cursor: state?.cursor ?? null,
    });
  }

  /**
   * Alarm work (DNS and RDAP lookups, D1 writes) runs here, not in the queue
   * consumer that armed it, and a Durable Object invocation does not inherit
   * the caller's request context. Observe it as its own processor operation so
   * those CLIENT spans reach the service graph.
   */
  alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    return observeDirectOtlp(
      {
        worker: "processor",
        operation: "scheduled",
        correlationId: crypto.randomUUID(),
        environment: this.env,
        context: { waitUntil: (promise) => this.ctx.waitUntil(promise) },
      },
      (tracedEnv) =>
        this.#runAlarm(
          alarmInfo,
          tracedEnv === this.env
            ? this.#handlers
            : createLeaseKindHandlerRegistry(tracedEnv, this.ctx.storage),
        ),
    );
  }

  async #runAlarm(
    alarmInfo: AlarmInvocationInfo | undefined,
    handlers: LeaseKindHandlerRegistry,
  ): Promise<void> {
    const retryCount = alarmInfo?.retryCount ?? 0;
    await this.#rearmAlarm();
    const dueKinds = this.#dueKinds(Date.now());
    if (retryCount >= 5) {
      for (const kind of dueKinds) {
        const cursor = this.#stateRow(kind)?.cursor ?? null;
        let errorCode = "poison-alarm";
        try {
          await this.#writeCoordinatorFailure({
            tenantId: this.ctx.id.name ?? "",
            kind,
            errorCode,
            retryCount,
            cursor,
            occurredAt: new Date().toISOString(),
          });
        } catch {
          errorCode = "history-write-failed";
        }
        this.#clearSchedule(kind);
        // Back in the queue like the rest of it, so that a poison alarm does not wake itself again.
        const interrupted = this.#runningSubject(kind);
        if (interrupted !== null) this.#retryOrDiscard(kind, interrupted.subject);
        if (this.#runningKind(kind) !== null) await this.#discardKindRun(kind);
        this.#finishRunState(kind, "failed", errorCode, cursor);
      }
      await this.#rearmAlarm();
      return;
    }

    for (const kind of LEASE_KINDS) {
      if (!dueKinds.includes(kind)) continue;
      this.#clearSchedule(kind);
      await this.#dispatchKind(kind, retryCount, handlers);
    }
    await this.#rearmAlarm();
  }

  #alertTriggers(): Record<string, number> {
    const times: Record<string, number> = {};
    for (const { source, triggered_at } of this.ctx.storage.sql.exec<{
      source: AlertWakeSource;
      triggered_at: number;
    }>("SELECT source,triggered_at FROM alert_trigger WHERE triggered_at IS NOT NULL")) {
      for (const rule of alertRulesWokenBy(source))
        times[rule] = Math.max(times[rule] ?? 0, triggered_at);
    }
    return times;
  }

  async #dispatchKind(
    kind: LeaseKind,
    retryCount: number,
    handlers: LeaseKindHandlerRegistry,
  ): Promise<void> {
    const lease = await this.acquireLease(
      kind,
      kind === "assessment" ? ASSESSMENT_LEASE_TTL_MS : HANDLER_LEASE_TTL_MS,
    );
    if (!lease.acquired || lease.leaseId === null) {
      // Alarm runs never overlap, so this lease belongs to a run that a restart cut short. Come back
      // when it expires: the caller has cleared the schedule, and nothing else would wake the queue.
      await this.scheduleNextRun(kind, lease.expiresAt);
      return;
    }

    try {
      const settlement = await this.#settleInterruptedRun(kind, retryCount);
      // Settling can use up the last subject or exhaust the evaluation attempt limit.
      if (!settlement.interrupted || settlement.retry) {
        await this.#runKind(kind, retryCount, handlers, lease.leaseId, lease.expiresAt);
      }
    } finally {
      await this.releaseLease(kind, lease.leaseId);
      if (
        kind === "assessment" &&
        this.#peekSubject(kind) === null &&
        this.ctx.storage.sql
          .exec("SELECT 1 FROM alert_trigger WHERE source='assessment' AND triggered_at IS NULL")
          .toArray().length
      ) {
        await this.scheduleNextRun("alert-evaluation", Date.now(), "assessment");
      }
    }
  }

  async #runKind(
    kind: LeaseKind,
    retryCount: number,
    handlers: LeaseKindHandlerRegistry,
    leaseId: string,
    leaseExpiresAt: number,
  ): Promise<void> {
    const tenantId = this.#tenantId();
    const startedAt = Date.now();
    const subject = this.#dequeueSubject(kind, startedAt);
    const existingKindAttempt = kind === "alert-evaluation" ? this.#kindAttempt(kind) : null;
    const batchStartedAt = existingKindAttempt?.batch_started_at ?? startedAt;
    if (kind === "alert-evaluation") {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO running_kind (kind, started_at, batch_started_at) VALUES (?, ?, ?)",
        kind,
        startedAt,
        batchStartedAt,
      );
    }
    this.#startRunState(kind, startedAt, subject);
    try {
      const result = await handlers[kind].runChunk({
        tenantId,
        ...(kind === "alert-evaluation"
          ? {
              triggeredAt: this.#alertTriggers(),
              ...(existingKindAttempt !== null && existingKindAttempt.attempts > 0
                ? { interruptedStartedAt: existingKindAttempt.batch_started_at }
                : {}),
            }
          : {}),
        leaseId,
        cursor: subject,
        // An assessment can still need to write its failure row after a handler rejects.
        deadlineAt:
          leaseExpiresAt -
          (kind === "assessment" ? ASSESSMENT_D1_BUDGET_MS : HANDLER_DEADLINE_SAFETY_MS),
      });
      if (subject !== null) this.#finishSubject(kind, subject);
      if (kind === "alert-evaluation") {
        this.#finishKindRun(kind, result.cursor === null, batchStartedAt);
      }
      const nextSubject = this.#peekSubject(kind);
      const cursor = result.cursor ?? nextSubject;
      this.#finishRunState(kind, result.outcome, result.errorCode, cursor);
      if (cursor !== null) {
        await this.scheduleNextRun(kind, Date.now());
      }
    } catch (error: unknown) {
      const handlerCode = kind === "assessment" ? assessmentFailureCode(error) : "handler-threw";
      logCoordinatorError("coordinator-handler-failed", {
        tenantId,
        kind,
        errorCode: handlerCode,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: boundedErrorMessage(error),
        elapsedMs: Date.now() - startedAt,
      });
      const errorCode = await this.#recordFailedRun(
        kind,
        subject,
        startedAt,
        handlerCode,
        retryCount,
      );
      if (subject !== null) this.#retryOrDiscard(kind, subject);
      const shouldRetryKind =
        kind === "alert-evaluation"
          ? await this.#retryOrDiscardKind(kind, batchStartedAt)
          : subject === null;
      const cursor = this.#peekSubject(kind);
      this.#finishRunState(kind, "failed", errorCode, cursor);
      // A subject kind with nothing left to run has nothing to retry.
      if ((subject === null && shouldRetryKind) || cursor !== null) {
        const failures = this.#stateRow(kind)?.consecutive_failures ?? 1;
        await this.scheduleNextRun(kind, Date.now() + retryDelayMs(failures));
      }
    }
  }

  /**
   * Settles a run that a restart cut short: alarm runs never overlap, so a record found at
   * dispatch has no run behind it. Unless an assessment already saved its result, the
   * interruption counts as a failed attempt.
   */
  async #settleInterruptedRun(
    kind: LeaseKind,
    retryCount: number,
  ): Promise<{ readonly interrupted: boolean; readonly retry: boolean }> {
    const run = this.#runningSubject(kind);
    if (run !== null) {
      const saved = kind === "assessment" ? await this.#savedAssessmentOutcome(run) : null;
      if (saved !== null && saved !== "failed") {
        this.#finishSubject(kind, run.subject);
        this.#finishRunState(kind, saved, null, this.#peekSubject(kind));
        return { interrupted: true, retry: this.#peekSubject(kind) !== null };
      }
      logCoordinatorError("coordinator-run-interrupted", {
        tenantId: this.#tenantId(),
        kind,
        errorCode: INTERRUPTED_RUN_CODE,
      });
      // A run that had saved its failure only missed being queued again.
      const errorCode =
        saved === "failed"
          ? INTERRUPTED_RUN_CODE
          : await this.#recordFailedRun(
              kind,
              run.subject,
              run.started_at,
              INTERRUPTED_RUN_CODE,
              retryCount,
            );
      this.#retryOrDiscard(kind, run.subject);
      this.#finishRunState(kind, "failed", errorCode, this.#peekSubject(kind));
      return { interrupted: true, retry: this.#peekSubject(kind) !== null };
    }

    const kindRun = this.#runningKind(kind);
    if (kindRun === null) return { interrupted: false, retry: false };
    logCoordinatorError("coordinator-run-interrupted", {
      tenantId: this.#tenantId(),
      kind,
      errorCode: INTERRUPTED_RUN_CODE,
    });
    const errorCode = await this.#recordFailedRun(
      kind,
      null,
      kindRun.started_at,
      INTERRUPTED_RUN_CODE,
      retryCount,
    );
    const retry = await this.#retryOrDiscardKind(kind, kindRun.batch_started_at);
    this.#finishRunState(kind, "failed", errorCode, null);
    return { interrupted: true, retry };
  }

  /** The outcome the interrupted run saved, or null when it saved none or D1 cannot say. */
  async #savedAssessmentOutcome(run: RunningSubjectRow): Promise<RunOutcome | null> {
    try {
      const row = await this.env.DB.prepare(
        `SELECT outcome FROM assessment_run
         WHERE tenant_id = ? AND domain IN (?, ?) AND started_at >= ?
         ORDER BY id DESC LIMIT 1`,
      )
        .bind(
          this.#tenantId(),
          run.subject,
          // A completed run is stored under its canonical name, a failed one under the subject.
          canonicalDomain(run.subject),
          new Date(run.started_at).toISOString(),
        )
        .first<{ outcome: RunOutcome }>();
      return row?.outcome ?? null;
    } catch {
      return null;
    }
  }

  /** Writes the failure history and returns the error code that the run state should show. */
  async #recordFailedRun(
    kind: LeaseKind,
    subject: string | null,
    startedAt: number,
    errorCode: string,
    retryCount: number,
  ): Promise<string> {
    const tenantId = this.#tenantId();
    try {
      if (subject !== null && kind === "assessment") {
        await this.#writeFailedAssessmentRun(tenantId, subject, startedAt, errorCode);
      } else {
        await this.#writeCoordinatorFailure({
          tenantId,
          kind,
          errorCode,
          retryCount,
          cursor: subject,
          occurredAt: new Date().toISOString(),
        });
      }
      return errorCode;
    } catch {
      return "history-write-failed";
    }
  }

  #tenantId(): string {
    return requiredValue(this.ctx.id.name ?? "", "tenant id");
  }

  #lease(kind: LeaseKind): LeaseRow | null {
    return (
      this.ctx.storage.sql
        .exec<LeaseRow>("SELECT lease_id, expires_at FROM lease WHERE kind = ?", kind)
        .toArray()[0] ?? null
    );
  }

  #claim(key: string): ClaimRow | null {
    return (
      this.ctx.storage.sql
        .exec<ClaimRow>(
          `SELECT claim_token, claimed_at, confirmed_at, deferred_until
           FROM event_claim WHERE event_key = ?`,
          key,
        )
        .toArray()[0] ?? null
    );
  }

  #stateRow(kind: LeaseKind): RunStateRow | null {
    return (
      this.ctx.storage.sql
        .exec<RunStateRow>(
          `SELECT last_started_at, last_finished_at, last_outcome,
                  last_error_code, consecutive_failures, cursor
           FROM run_state WHERE kind = ?`,
          kind,
        )
        .toArray()[0] ?? null
    );
  }

  #nextRunAt(kind: LeaseKind): number | null {
    return (
      this.ctx.storage.sql
        .exec<{ next_run_at: number }>("SELECT next_run_at FROM schedule WHERE kind = ?", kind)
        .toArray()[0]?.next_run_at ?? null
    );
  }

  #dueKinds(now: number): LeaseKind[] {
    const due = new Set(
      this.ctx.storage.sql
        .exec<ScheduleRow>(
          `SELECT kind, next_run_at FROM (${WAKE_TIMES}) WHERE next_run_at <= ?`,
          now,
        )
        .toArray()
        .map(({ kind }) => kind),
    );
    return LEASE_KINDS.filter((kind) => due.has(kind));
  }

  /** Takes the next subject off the queue and records it as running until its run is settled. */
  #dequeueSubject(kind: LeaseKind, startedAt: number): string | null {
    const subject = this.#peekSubject(kind);
    if (subject !== null) {
      this.ctx.storage.sql.exec(
        "DELETE FROM pending_subject WHERE kind = ? AND subject = ?",
        kind,
        subject,
      );
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO running_subject (kind, subject, started_at) VALUES (?, ?, ?)",
        kind,
        subject,
        startedAt,
      );
    }
    return subject;
  }

  #runningSubject(kind: LeaseKind): RunningSubjectRow | null {
    return (
      this.ctx.storage.sql
        .exec<RunningSubjectRow>(
          "SELECT subject, started_at FROM running_subject WHERE kind = ?",
          kind,
        )
        .toArray()[0] ?? null
    );
  }

  #finishSubject(kind: LeaseKind, subject: string): void {
    this.ctx.storage.sql.exec("DELETE FROM running_subject WHERE kind = ?", kind);
    this.#clearAttempts(kind, subject);
  }

  #runningKind(kind: LeaseKind): RunningKindRow | null {
    return (
      this.ctx.storage.sql
        .exec<RunningKindRow>(
          "SELECT started_at, batch_started_at FROM running_kind WHERE kind = ?",
          kind,
        )
        .toArray()[0] ?? null
    );
  }

  #kindAttempt(kind: LeaseKind): KindAttemptRow | null {
    return (
      this.ctx.storage.sql
        .exec<KindAttemptRow>(
          "SELECT attempts, batch_started_at FROM kind_attempt WHERE kind = ?",
          kind,
        )
        .toArray()[0] ?? null
    );
  }

  #finishKindRun(kind: LeaseKind, clearAttempts: boolean, batchStartedAt: number): void {
    this.ctx.storage.sql.exec("DELETE FROM running_kind WHERE kind = ?", kind);
    if (clearAttempts) {
      this.ctx.storage.sql.exec("DELETE FROM kind_attempt WHERE kind = ?", kind);
    } else {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO kind_attempt (kind, attempts, batch_started_at) VALUES (?, 0, ?)",
        kind,
        batchStartedAt,
      );
    }
  }

  async #discardKindRun(kind: LeaseKind): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM running_kind WHERE kind = ?", kind);
    this.ctx.storage.sql.exec("DELETE FROM kind_attempt WHERE kind = ?", kind);
    if (kind === "alert-evaluation") {
      await this.ctx.storage.delete(ALERT_EVALUATION_BATCH_KEY);
    }
  }

  /**
   * Counts a failed or interrupted evaluation attempt and returns whether it stays within the
   * attempt budget. Discards the in-progress batch and pending schedule at the limit.
   */
  async #retryOrDiscardKind(kind: LeaseKind, batchStartedAt: number): Promise<boolean> {
    this.ctx.storage.sql.exec("DELETE FROM running_kind WHERE kind = ?", kind);
    const attempts = this.ctx.storage.sql
      .exec<{ attempts: number }>(
        `INSERT INTO kind_attempt (kind, attempts, batch_started_at) VALUES (?, 1, ?)
         ON CONFLICT (kind) DO UPDATE SET attempts = attempts + 1
         RETURNING attempts`,
        kind,
        batchStartedAt,
      )
      .one().attempts;
    if (attempts < MAX_EVALUATION_ATTEMPTS) return true;
    await this.#discardKindRun(kind);
    this.#clearSchedule(kind);
    logCoordinatorError("coordinator-evaluation-discarded", {
      tenantId: this.#tenantId(),
      kind,
      attempts,
    });
    return false;
  }

  /** Counts a failed attempt, then queues the subject again or drops it at the attempt limit. */
  #retryOrDiscard(kind: LeaseKind, subject: string): void {
    const attempts = this.#recordAttempt(kind, subject);
    if (attempts < MAX_SUBJECT_ATTEMPTS) {
      this.ctx.storage.sql.exec("DELETE FROM running_subject WHERE kind = ?", kind);
      this.#requeueSubject(kind, subject);
      return;
    }
    this.#finishSubject(kind, subject);
    logCoordinatorError("coordinator-subject-discarded", {
      tenantId: this.#tenantId(),
      kind,
      attempts,
    });
  }

  /**
   * Puts a failed subject behind every subject already pending, so a subject that fails on every
   * attempt cannot hold the head of the queue and starve the rest of the tenant.
   */
  #requeueSubject(kind: LeaseKind, subject: string): void {
    const latest =
      this.ctx.storage.sql
        .exec<{ latest: number | null }>(
          "SELECT MAX(enqueued_at) AS latest FROM pending_subject WHERE kind = ?",
          kind,
        )
        .one().latest ?? 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_subject (kind, subject, enqueued_at)
       VALUES (?, ?, ?)
       ON CONFLICT (kind, subject) DO NOTHING`,
      kind,
      subject,
      Math.max(Date.now(), latest + 1),
    );
  }

  #recordAttempt(kind: LeaseKind, subject: string): number {
    return this.ctx.storage.sql
      .exec<{ attempts: number }>(
        `INSERT INTO subject_attempt (kind, subject, attempts) VALUES (?, ?, 1)
         ON CONFLICT (kind, subject) DO UPDATE SET attempts = attempts + 1
         RETURNING attempts`,
        kind,
        subject,
      )
      .one().attempts;
  }

  #clearAttempts(kind: LeaseKind, subject: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM subject_attempt WHERE kind = ? AND subject = ?",
      kind,
      subject,
    );
  }

  #peekSubject(kind: LeaseKind): string | null {
    return (
      this.ctx.storage.sql
        .exec<SubjectRow>(
          `SELECT subject FROM pending_subject WHERE kind = ?
           ORDER BY enqueued_at, subject LIMIT 1`,
          kind,
        )
        .toArray()[0]?.subject ?? null
    );
  }

  #clearSchedule(kind: LeaseKind): void {
    this.ctx.storage.sql.exec("DELETE FROM schedule WHERE kind = ?", kind);
  }

  #startRunState(kind: LeaseKind, startedAt: number, cursor: string | null): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO run_state
         (kind, last_started_at, last_finished_at, last_outcome,
          last_error_code, consecutive_failures, cursor)
       VALUES (?, ?, NULL, NULL, NULL, 0, ?)
       ON CONFLICT (kind) DO UPDATE SET
         last_started_at = excluded.last_started_at,
         cursor = excluded.cursor`,
      kind,
      startedAt,
      cursor,
    );
  }

  #finishRunState(
    kind: LeaseKind,
    outcome: RunOutcome,
    errorCode: string | null,
    cursor: string | null,
  ): void {
    const previousFailures = this.#stateRow(kind)?.consecutive_failures ?? 0;
    const failures = outcome === "failed" ? previousFailures + 1 : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO run_state
         (kind, last_started_at, last_finished_at, last_outcome,
          last_error_code, consecutive_failures, cursor)
       VALUES (?, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT (kind) DO UPDATE SET
         last_finished_at = excluded.last_finished_at,
         last_outcome = excluded.last_outcome,
         last_error_code = excluded.last_error_code,
         consecutive_failures = excluded.consecutive_failures,
         cursor = excluded.cursor`,
      kind,
      Date.now(),
      outcome,
      errorCode,
      failures,
      cursor,
    );
  }

  async #rearmAlarm(): Promise<void> {
    const earliest = this.ctx.storage.sql
      .exec<{ next_run_at: number }>(
        `SELECT next_run_at FROM (${WAKE_TIMES}) ORDER BY next_run_at LIMIT 1`,
      )
      .toArray()[0]?.next_run_at;
    if (earliest === undefined) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(earliest, Date.now()));
  }

  async #writeCoordinatorFailure(failure: CoordinatorFailure): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO coordinator_failure
         (tenant_id, kind, error_code, retry_count, cursor, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        failure.tenantId,
        failure.kind,
        failure.errorCode,
        failure.retryCount,
        failure.cursor,
        failure.occurredAt,
      )
      .run();
  }

  async #writeFailedAssessmentRun(
    tenantId: string,
    subject: string,
    startedAt: number,
    errorCode: string,
  ): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO assessment_run
         (tenant_id, domain, started_at, finished_at, score, grade,
          kind, outcome, error_code)
       VALUES (?, ?, ?, ?, NULL, NULL, 'assessment', 'failed', ?)`,
    )
      .bind(
        tenantId,
        subject,
        new Date(startedAt).toISOString(),
        new Date().toISOString(),
        errorCode,
      )
      .run();
  }
}

function clampLeaseTtl(value: number): number {
  return Math.min(Math.max(Math.trunc(value), MIN_LEASE_TTL_MS), MAX_LEASE_TTL_MS);
}

function normalizedEpochMs(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : Date.now();
}

function normalizedWindow(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function retryDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.trunc(consecutiveFailures) - 1);
  return Math.min(RETRY_DELAY_BASE_MS * 2 ** exponent, RETRY_DELAY_MAX_MS);
}

/**
 * The message of a thrown value, cut to a fixed length with mailbox addresses removed, so a
 * failure's cause reaches the logs without carrying an address read from DNS or a report.
 */
export function boundedErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "non-error value thrown";
  return error.message
    .replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, "[address]")
    .slice(0, MAX_LOGGED_ERROR_MESSAGE_LENGTH);
}

function logCoordinatorError(event: string, fields: Record<string, string | number>): void {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event,
      worker: "processor",
      ...fields,
    }),
  );
}

function requiredValue(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) throw new Error(`${label} is required.`);
  return normalized;
}
