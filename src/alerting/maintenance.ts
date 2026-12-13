import type { AlertSeverity } from "../shared/types";
import { deliveryIdempotencyKey } from "./channels/webhook-delivery";
import {
  type AlertDispatchRequest,
  isChatCeilingDeferral,
  isRateLimitedFailure,
  MAX_CAPACITY_DEFERRAL_MS,
} from "./engine";
import type { AlertAttemptOutcome, AlertDatabase, AlertQuery } from "./repository";

const RETRY_BASE_MS = 5_000;
const RATE_LIMIT_RETRY_DELAY_MS = 61_000;
const MAX_ATTEMPTS = 3;

export interface RetryableEventChannel {
  readonly eventId: number;
  readonly eventKey: string | null;
  readonly claimToken: string | null;
  readonly deliveryState: "pending" | "delivered";
  readonly request: AlertDispatchRequest;
  readonly channelId: string;
  readonly attemptNumber: number;
  readonly lastAttemptAt: string | null;
  readonly lastOutcome: AlertAttemptOutcome | null;
  readonly lastStatusCode?: number | null;
  readonly lastDetail?: string | null;
  readonly createdAt?: string;
  readonly anotherChannelDelivered: boolean;
}

export interface PendingAlertDigest {
  readonly digestId: string;
  readonly channelId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly attemptNumber: number;
  readonly lastAttemptAt: string | null;
  readonly lastOutcome: AlertAttemptOutcome | null;
  readonly lastStatusCode?: number | null;
  readonly lastDetail?: string | null;
}

export interface OpenAlertDigest {
  readonly digestId: string;
  readonly channelId: string;
  readonly periodStart: string;
}

export interface AlertDigestMember {
  readonly eventId: number;
  readonly ruleType: string;
  readonly policyDomain: string | null;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly createdAt: string;
}

export interface FrozenAlertDigest extends PendingAlertDigest {
  readonly members: readonly AlertDigestMember[];
}

export interface AlertMaintenanceStore {
  listEventDeliveryObligations(tenantId: string): Promise<readonly RetryableEventChannel[]>;
  listOpenDigests?(tenantId: string, frozenSince: string): Promise<readonly OpenAlertDigest[]>;
  listPendingDigests(tenantId: string): Promise<readonly PendingAlertDigest[]>;
  freezeDigest(tenantId: string, digestId: string, periodEnd: string): Promise<FrozenAlertDigest>;
  loadDigest(tenantId: string, digestId: string): Promise<FrozenAlertDigest>;
  appendAttempt(
    tenantId: string,
    attempt: {
      attemptId: string;
      eventId: number | null;
      digestId: string | null;
      channelId: string;
      idempotencyKey?: string;
      attemptNumber: number;
      at: string;
      outcome: AlertAttemptOutcome;
      statusCode: number | null;
      detail: string | null;
    },
  ): Promise<void>;
  setEventDeliveryState(
    tenantId: string,
    eventId: number,
    state: "delivered" | "failed",
    at: string,
  ): Promise<void>;
  setDigestDelivered(tenantId: string, digestId: string): Promise<void>;
  failDigestAndCarryForward(
    tenantId: string,
    digestId: string,
    nextDigestId: string,
  ): Promise<void>;
}

export interface AlertMaintenanceCoordinator {
  claimEvent?(
    key: string,
    withinMs: number,
  ): Promise<{
    claimed: boolean;
    claimToken: string | null;
    suppressedUntil: number | null;
  }>;
  deferEvent(key: string, claimToken: string, withinMs: number): Promise<void>;
  confirmEvent(key: string, claimToken: string): Promise<boolean>;
  scheduleNextRun(kind: "alert-evaluation", atEpochMs: number): Promise<void>;
}

export interface AlertEventChannelDelivery {
  deliver(
    channelId: string,
    event: AlertDispatchRequest,
    identity: { readonly eventId: number },
  ): Promise<AlertDeliveryResult>;
}

export interface AlertDigestDelivery {
  deliver(digest: FrozenAlertDigest): Promise<AlertDeliveryResult>;
}

export interface AlertDeliveryResult {
  readonly outcome: AlertAttemptOutcome;
  readonly statusCode: number | null;
  readonly detail: string | null;
}

export class AlertMaintenanceProcessor {
  readonly #store: AlertMaintenanceStore;
  readonly #coordinator: AlertMaintenanceCoordinator;
  readonly #eventDelivery: AlertEventChannelDelivery;
  readonly #digestDelivery: AlertDigestDelivery;
  readonly #now: () => Date;
  readonly #id: () => string;

  constructor(options: {
    store: AlertMaintenanceStore;
    coordinator: AlertMaintenanceCoordinator;
    eventDelivery: AlertEventChannelDelivery;
    digestDelivery: AlertDigestDelivery;
    now?: () => Date;
    id?: () => string;
  }) {
    this.#store = options.store;
    this.#coordinator = options.coordinator;
    this.#eventDelivery = options.eventDelivery;
    this.#digestDelivery = options.digestDelivery;
    this.#now = options.now ?? (() => new Date());
    this.#id = options.id ?? (() => crypto.randomUUID());
  }

  async processEventRetries(
    tenantId: string,
    options: { readonly deadlineAt?: number } = {},
  ): Promise<void> {
    const work = await this.#store.listEventDeliveryObligations(tenantId);
    const byEvent = groupByEvent(work);
    const deferredChannels = new Set<string>();
    let nextRunAt: number | null = null;
    for (const obligations of byEvent.values()) {
      let delivered = obligations.some(
        (obligation) =>
          obligation.lastOutcome === "delivered" || obligation.anotherChannelDelivered,
      );
      let retryable = false;
      let rateLimitDeferred = false;
      for (const obligation of obligations) {
        if (deadlineReached(this.#now(), options.deadlineAt)) {
          await this.#coordinator.scheduleNextRun("alert-evaluation", this.#now().getTime());
          return;
        }
        if (
          obligation.lastOutcome === "delivered" ||
          obligation.lastOutcome === "permanent-failure"
        ) {
          continue;
        }
        if (obligation.attemptNumber > MAX_ATTEMPTS) continue;
        const now = this.#now();
        if (
          deferredChannels.has(obligation.channelId) &&
          !capacityDeferralExpired(obligation.createdAt, now)
        ) {
          retryable = true;
          rateLimitDeferred = true;
          nextRunAt = earliest(nextRunAt, now.getTime() + RATE_LIMIT_RETRY_DELAY_MS);
          continue;
        }
        if (obligation.lastOutcome === "retryable-failure") {
          const lastAttemptAt = obligation.lastAttemptAt;
          if (lastAttemptAt !== null) {
            const rateLimited = isRateLimitedFailure(
              obligation.lastStatusCode,
              obligation.lastDetail,
            );
            const readyAt =
              Date.parse(lastAttemptAt) + retryDelayMs(obligation.attemptNumber - 1, rateLimited);
            if (Number.isFinite(readyAt) && now.getTime() < readyAt) {
              retryable = true;
              nextRunAt = earliest(nextRunAt, readyAt);
              continue;
            }
          }
        }
        const result = await safeDeliver(() =>
          this.#eventDelivery.deliver(obligation.channelId, obligation.request, {
            eventId: obligation.eventId,
          }),
        );
        if (
          isChatCeilingDeferral(result.outcome, result.statusCode, result.detail) &&
          !capacityDeferralExpired(obligation.createdAt, now)
        ) {
          deferredChannels.add(obligation.channelId);
          rateLimitDeferred = true;
          retryable = true;
          nextRunAt = earliest(nextRunAt, now.getTime() + RATE_LIMIT_RETRY_DELAY_MS);
          continue;
        }
        await this.#store.appendAttempt(tenantId, {
          attemptId: this.#id(),
          eventId: obligation.eventId,
          digestId: null,
          channelId: obligation.channelId,
          idempotencyKey: deliveryIdempotencyKey({
            eventId: obligation.eventId,
            channelId: obligation.channelId,
          }),
          attemptNumber: obligation.attemptNumber,
          at: now.toISOString(),
          ...result,
        });
        delivered ||= result.outcome === "delivered";
        if (result.outcome === "retryable-failure" && obligation.attemptNumber < MAX_ATTEMPTS) {
          retryable = true;
          const rateLimited = isRateLimitedFailure(result.statusCode, result.detail);
          rateLimitDeferred ||= rateLimited;
          nextRunAt = earliest(
            nextRunAt,
            now.getTime() + retryDelayMs(obligation.attemptNumber, rateLimited),
          );
        }
      }
      const first = obligations[0];
      if (first === undefined) continue;
      if (delivered) {
        if (first.deliveryState === "pending") {
          await this.#store.setEventDeliveryState(
            tenantId,
            first.eventId,
            "delivered",
            this.#now().toISOString(),
          );
          await this.#confirm(first);
        }
      } else if (!retryable) {
        await this.#store.setEventDeliveryState(
          tenantId,
          first.eventId,
          "failed",
          this.#now().toISOString(),
        );
        await this.#confirm(first);
      } else if (rateLimitDeferred && first.eventKey !== null && first.claimToken !== null) {
        // A retry can be the first attempt to encounter a rate limit.
        await this.#coordinator.deferEvent(
          first.eventKey,
          first.claimToken,
          Math.min(MAX_CAPACITY_DEFERRAL_MS, first.request.dedupeWindowSeconds * 1000),
        );
      }
    }
    if (nextRunAt !== null) {
      await this.#coordinator.scheduleNextRun("alert-evaluation", nextRunAt);
    }
  }

  async processDigests(
    tenantId: string,
    options: {
      readonly freezeOpen?: boolean;
      readonly deadlineAt?: number;
    } = {},
  ): Promise<void> {
    const pending = [...(await this.#store.listPendingDigests(tenantId))];
    const alreadyFrozen = new Set<string>();
    if (options.freezeOpen && this.#store.listOpenDigests !== undefined) {
      const frozenAt = this.#now().toISOString();
      const frozenSince = startOfUtcDay(this.#now()).toISOString();
      for (const open of await this.#store.listOpenDigests(tenantId, frozenSince)) {
        if (deadlineReached(this.#now(), options.deadlineAt)) {
          await this.#coordinator.scheduleNextRun("alert-evaluation", this.#now().getTime());
          return;
        }
        const frozen = await this.#store.freezeDigest(tenantId, open.digestId, frozenAt);
        alreadyFrozen.add(frozen.digestId);
        if (frozen.members.length === 0) {
          await this.#store.setDigestDelivered(tenantId, frozen.digestId);
          continue;
        }
        pending.push({
          digestId: frozen.digestId,
          channelId: frozen.channelId,
          periodStart: frozen.periodStart,
          periodEnd: frozen.periodEnd,
          attemptNumber: 0,
          lastAttemptAt: null,
          lastOutcome: null,
        });
      }
    }
    const deferredChannels = new Set<string>();
    let nextRunAt: number | null = null;
    for (const candidate of pending) {
      if (deadlineReached(this.#now(), options.deadlineAt)) {
        await this.#coordinator.scheduleNextRun("alert-evaluation", this.#now().getTime());
        return;
      }
      const now = this.#now();
      if (candidate.lastOutcome === "delivered") {
        await this.#store.setDigestDelivered(tenantId, candidate.digestId);
        continue;
      }
      if (
        candidate.lastOutcome === "permanent-failure" ||
        candidate.attemptNumber >= MAX_ATTEMPTS
      ) {
        await this.#store.failDigestAndCarryForward(tenantId, candidate.digestId, this.#id());
        continue;
      }
      if (candidate.lastOutcome === "retryable-failure") {
        const lastAttemptAt = candidate.lastAttemptAt;
        if (lastAttemptAt === null) {
          throw new Error("retryable digest has no attempt timestamp");
        }
        const rateLimited = isRateLimitedFailure(candidate.lastStatusCode, candidate.lastDetail);
        const readyAt =
          Date.parse(lastAttemptAt) + retryDelayMs(candidate.attemptNumber, rateLimited);
        if (now.getTime() < readyAt) {
          nextRunAt = earliest(nextRunAt, readyAt);
          continue;
        }
      }
      const digest =
        candidate.periodEnd === candidate.periodStart &&
        candidate.attemptNumber === 0 &&
        !alreadyFrozen.has(candidate.digestId)
          ? await this.#store.freezeDigest(tenantId, candidate.digestId, now.toISOString())
          : await this.#store.loadDigest(tenantId, candidate.digestId);
      if (digest.members.length === 0) {
        await this.#store.setDigestDelivered(tenantId, digest.digestId);
        continue;
      }
      if (
        deferredChannels.has(digest.channelId) &&
        !capacityDeferralExpired(digest.periodEnd, now)
      ) {
        nextRunAt = earliest(nextRunAt, now.getTime() + RATE_LIMIT_RETRY_DELAY_MS);
        continue;
      }
      const attemptNumber = candidate.attemptNumber + 1;
      const result = await safeDeliver(() => this.#digestDelivery.deliver(digest));
      if (
        isChatCeilingDeferral(result.outcome, result.statusCode, result.detail) &&
        !capacityDeferralExpired(digest.periodEnd, now)
      ) {
        deferredChannels.add(digest.channelId);
        nextRunAt = earliest(nextRunAt, now.getTime() + RATE_LIMIT_RETRY_DELAY_MS);
        continue;
      }
      await this.#store.appendAttempt(tenantId, {
        attemptId: this.#id(),
        eventId: null,
        digestId: digest.digestId,
        channelId: digest.channelId,
        idempotencyKey: deliveryIdempotencyKey({
          digestId: digest.digestId,
          channelId: digest.channelId,
        }),
        attemptNumber,
        at: now.toISOString(),
        ...result,
      });
      if (result.outcome === "delivered") {
        await this.#store.setDigestDelivered(tenantId, digest.digestId);
      } else if (result.outcome === "retryable-failure" && attemptNumber < MAX_ATTEMPTS) {
        const rateLimited = isRateLimitedFailure(result.statusCode, result.detail);
        nextRunAt = earliest(nextRunAt, now.getTime() + retryDelayMs(attemptNumber, rateLimited));
      } else {
        await this.#store.failDigestAndCarryForward(tenantId, digest.digestId, this.#id());
      }
    }
    if (nextRunAt !== null) {
      await this.#coordinator.scheduleNextRun("alert-evaluation", nextRunAt);
    }
  }

  async #confirm(event: RetryableEventChannel): Promise<void> {
    if (event.eventKey === null || event.claimToken === null) return;
    const confirmed = await this.#coordinator.confirmEvent(event.eventKey, event.claimToken);
    if (confirmed) return;
    // The alert event is already durably persisted and resolved in D1. If the
    // 60-second unconfirmed grace period elapsed before retry completed,
    // re-claim and confirm the dedupe window idempotently instead of throwing
    // and aborting subsequent retries and digests in this batch.
    if (this.#coordinator.claimEvent !== undefined) {
      const reclaimed = await this.#coordinator.claimEvent(
        event.eventKey,
        event.request.dedupeWindowSeconds * 1_000,
      );
      if (reclaimed.claimed && reclaimed.claimToken !== null) {
        await this.#coordinator.confirmEvent(event.eventKey, reclaimed.claimToken);
      }
    }
  }
}

export function createD1AlertMaintenanceStore(database: AlertDatabase): AlertMaintenanceStore {
  return {
    async listEventDeliveryObligations(tenantId) {
      const tenant = requiredTenant(tenantId);
      const rows = await database.all({
        sql: `
          WITH ranked AS (
            SELECT attempt.*,
                   ROW_NUMBER() OVER (
                     PARTITION BY attempt.event_id, attempt.channel_id
                     ORDER BY attempt.attempt_number DESC, attempt.at DESC
                   ) AS rank
            FROM alert_delivery_attempt AS attempt
            WHERE attempt.tenant_id = ? AND attempt.event_id IS NOT NULL
          ), latest AS (
            SELECT * FROM ranked WHERE rank = 1
          )
          SELECT
            event.tenant_id, event.id, event.event_key, event.claim_token,
            CASE
              WHEN event.delivery_state IS NULL AND event.delivered_at IS NULL
                THEN 'pending'
              WHEN event.delivery_state IS NULL THEN 'delivered'
              ELSE event.delivery_state
            END AS delivery_state,
            event.alert_rule_id, event.domain,
            event.event_type, event.severity, event.detail, event.created_at, rule.rule_type,
            rule.config_json, obligation.channel_id,
            COALESCE(latest.attempt_number, 0) + 1 AS attempt_number,
            latest.at, latest.outcome, latest.status_code, latest.detail AS attempt_detail,
            EXISTS (
              SELECT 1 FROM alert_event_channel AS delivered
              WHERE delivered.tenant_id = event.tenant_id
                AND delivered.event_id = event.id
                AND delivered.state = 'delivered'
            ) AS another_channel_delivered
          FROM alert_event_channel AS obligation
          INNER JOIN alert_event AS event
            ON event.tenant_id = obligation.tenant_id
           AND event.id = obligation.event_id
          INNER JOIN alert_rule AS rule
            ON rule.tenant_id = event.tenant_id
           AND rule.id = event.alert_rule_id
          LEFT JOIN latest
            ON latest.event_id = event.id
           AND latest.channel_id = obligation.channel_id
          WHERE event.tenant_id = ?
            AND obligation.state = 'pending'
          ORDER BY event.id, obligation.channel_id
        `,
        params: [tenant, tenant],
      });
      return rows.map((row) => retryableEventFromRow(row, tenant));
    },
    async listPendingDigests(tenantId) {
      const tenant = requiredTenant(tenantId);
      const rows = await database.all({
        sql: `
          WITH ranked AS (
            SELECT attempt.*,
                   ROW_NUMBER() OVER (
                     PARTITION BY attempt.digest_id
                     ORDER BY attempt.attempt_number DESC, attempt.at DESC
                   ) AS rank
            FROM alert_delivery_attempt AS attempt
            WHERE attempt.tenant_id = ? AND attempt.digest_id IS NOT NULL
          )
          SELECT digest.tenant_id, digest.digest_id, digest.channel_id,
                 digest.period_start, digest.period_end,
                 COALESCE(ranked.attempt_number, 0) AS attempt_number,
                 ranked.at, ranked.outcome, ranked.status_code, ranked.detail
          FROM alert_digest AS digest
          LEFT JOIN ranked
            ON ranked.digest_id = digest.digest_id AND ranked.rank = 1
          WHERE digest.tenant_id = ? AND digest.state = 'pending'
          ORDER BY digest.period_start, digest.channel_id, digest.digest_id
        `,
        params: [tenant, tenant],
      });
      return rows.map((row) => pendingDigestFromRow(row, tenant));
    },
    async listOpenDigests(tenantId, frozenSince) {
      const tenant = requiredTenant(tenantId);
      const since = validTimestamp(frozenSince, "digest freeze boundary");
      const rows = await database.all({
        sql: `
          SELECT open.tenant_id, open.digest_id, open.channel_id,
                 open.period_start
          FROM alert_digest AS open
          WHERE open.tenant_id = ? AND open.state = 'open'
            AND EXISTS (
              SELECT 1 FROM alert_digest_member AS member
              WHERE member.tenant_id = open.tenant_id
                AND member.digest_id = open.digest_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM alert_digest AS frozen
              WHERE frozen.tenant_id = open.tenant_id
                AND frozen.channel_id = open.channel_id
                AND frozen.state != 'open'
                AND frozen.period_end >= ?
            )
          ORDER BY open.period_start, open.channel_id, open.digest_id
        `,
        params: [tenant, since],
      });
      return rows.map((row) => openDigestFromRow(row, tenant));
    },
    async freezeDigest(tenantId, digestId, periodEnd) {
      const tenant = requiredTenant(tenantId);
      const id = requiredValue(digestId, "digest id");
      const at = validTimestamp(periodEnd, "digest period end");
      const row = await database.first({
        sql: `
          UPDATE alert_digest
          SET state = 'pending', period_end = ?
          WHERE tenant_id = ? AND digest_id = ? AND state = 'open'
          RETURNING tenant_id, digest_id, channel_id, period_start, period_end
        `,
        params: [at, tenant, id],
      });
      if (row === null) throw new Error("open digest not found");
      return loadFrozenDigest(database, tenant, digestBaseFromRow(row, tenant));
    },
    async loadDigest(tenantId, digestId) {
      const tenant = requiredTenant(tenantId);
      const id = requiredValue(digestId, "digest id");
      const row = await database.first({
        sql: `
          SELECT tenant_id, digest_id, channel_id, period_start, period_end
          FROM alert_digest
          WHERE tenant_id = ? AND digest_id = ? AND state = 'pending'
        `,
        params: [tenant, id],
      });
      if (row === null) throw new Error("pending digest not found");
      return loadFrozenDigest(database, tenant, digestBaseFromRow(row, tenant));
    },
    async appendAttempt(tenantId, attempt) {
      const tenant = requiredTenant(tenantId);
      const at = validTimestamp(attempt.at, "alert attempt time");
      const queries: AlertQuery[] = [
        {
          sql: `
            INSERT INTO alert_delivery_attempt (
              tenant_id, attempt_id, event_id, digest_id, channel_id,
              attempt_number, at, outcome, status_code, detail, idempotency_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          params: [
            tenant,
            attempt.attemptId,
            attempt.eventId,
            attempt.digestId,
            attempt.channelId,
            attempt.attemptNumber,
            at,
            attempt.outcome,
            attempt.statusCode,
            attempt.detail,
            attempt.idempotencyKey ?? null,
          ],
        },
        {
          sql: `
            UPDATE alert_channel
            SET
              last_attempt_at = CASE
                WHEN last_attempt_at IS NULL OR last_attempt_at <= ?3
                  THEN ?3
                ELSE last_attempt_at
              END,
              last_outcome = CASE
                WHEN last_attempt_at IS NULL OR last_attempt_at <= ?3
                  THEN ?4
                ELSE last_outcome
              END
            WHERE tenant_id = ?1 AND channel_id = ?2
          `,
          params: [tenant, attempt.channelId, at, attempt.outcome],
        },
      ];
      if (attempt.eventId !== null) {
        queries.push({
          sql: `
            UPDATE alert_event_channel
            SET state = CASE
                  WHEN ?5 = 'delivered' THEN 'delivered'
                  WHEN ?5 = 'permanent-failure' THEN 'permanently-failed'
                  WHEN ?4 >= 3 THEN 'exhausted'
                  ELSE 'pending'
                END,
                resolved_at = CASE
                  WHEN ?5 = 'delivered' OR ?5 = 'permanent-failure' OR ?4 >= 3
                    THEN ?6
                  ELSE NULL
                END
            WHERE tenant_id = ?1 AND event_id = ?2 AND channel_id = ?3
          `,
          params: [
            tenant,
            attempt.eventId,
            attempt.channelId,
            attempt.attemptNumber,
            attempt.outcome,
            at,
          ],
        });
      }
      await database.batch(queries);
    },
    async setEventDeliveryState(tenantId, eventId, state, at) {
      const tenant = requiredTenant(tenantId);
      const row = await database.first({
        sql: `
          UPDATE alert_event
          SET delivery_state = ?3,
              delivered_at = CASE WHEN ?3 = 'delivered' THEN ?4 ELSE NULL END
          WHERE tenant_id = ?1 AND id = ?2
          RETURNING tenant_id
        `,
        params: [tenant, eventId, state, validTimestamp(at, "event state time")],
      });
      if (row?.tenant_id !== tenant) throw new Error("alert event not found");
    },
    async setDigestDelivered(tenantId, digestId) {
      const tenant = requiredTenant(tenantId);
      const row = await database.first({
        sql: `
          UPDATE alert_digest SET state = 'delivered'
          WHERE tenant_id = ? AND digest_id = ? AND state = 'pending'
          RETURNING tenant_id
        `,
        params: [tenant, requiredValue(digestId, "digest id")],
      });
      if (row?.tenant_id !== tenant) throw new Error("pending digest not found");
    },
    async failDigestAndCarryForward(tenantId, digestId, nextDigestId) {
      const tenant = requiredTenant(tenantId);
      const failedId = requiredValue(digestId, "digest id");
      const carryDigestId = requiredValue(nextDigestId, "next digest id");
      const results = await database.batch([
        {
          sql: `
            UPDATE alert_digest SET state = 'failed'
            WHERE tenant_id = ? AND digest_id = ? AND state = 'pending'
            RETURNING tenant_id
          `,
          params: [tenant, failedId],
        },
        {
          sql: `
            INSERT INTO alert_digest (
              tenant_id, digest_id, channel_id, period_start, period_end, state
            )
            SELECT failed.tenant_id, ?, failed.channel_id, failed.period_end, NULL, 'open'
            FROM alert_digest AS failed
            WHERE failed.tenant_id = ? AND failed.digest_id = ? AND failed.state = 'failed'
              AND EXISTS (
                SELECT 1 FROM alert_digest_member AS member
                WHERE member.tenant_id = failed.tenant_id
                  AND member.digest_id = failed.digest_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM alert_digest AS existing
                WHERE existing.tenant_id = failed.tenant_id
                  AND existing.channel_id = failed.channel_id
                  AND existing.state = 'open'
              )
          `,
          params: [carryDigestId, tenant, failedId],
        },
        {
          sql: `
            INSERT OR IGNORE INTO alert_digest_member (
              tenant_id, digest_id, event_id, channel_id
            )
            SELECT member.tenant_id, open.digest_id,
                   member.event_id, member.channel_id
            FROM alert_digest_member AS member
            INNER JOIN alert_digest AS failed
              ON failed.tenant_id = member.tenant_id
             AND failed.digest_id = member.digest_id
            INNER JOIN alert_digest AS open
              ON open.tenant_id = failed.tenant_id
             AND open.channel_id = failed.channel_id
             AND open.state = 'open'
            WHERE member.tenant_id = ? AND member.digest_id = ?
          `,
          params: [tenant, failedId],
        },
      ]);
      if (results[0]?.[0]?.tenant_id !== tenant) {
        throw new Error("pending digest not found");
      }
    },
  };
}

async function loadFrozenDigest(
  database: AlertDatabase,
  tenantId: string,
  digest: Omit<FrozenAlertDigest, "members">,
): Promise<FrozenAlertDigest> {
  const rows = await database.all({
    sql: `
      SELECT event.tenant_id, event.id, rule.rule_type, event.domain,
             event.event_type, event.severity, event.detail, event.created_at
      FROM alert_digest_member AS member
      INNER JOIN alert_event AS event
        ON event.tenant_id = member.tenant_id AND event.id = member.event_id
      INNER JOIN alert_rule AS rule
        ON rule.tenant_id = event.tenant_id AND rule.id = event.alert_rule_id
      WHERE member.tenant_id = ? AND member.digest_id = ?
      ORDER BY event.created_at, event.id
    `,
    params: [tenantId, digest.digestId],
  });
  return {
    ...digest,
    members: rows.map((row) => digestMemberFromRow(row, tenantId)),
  };
}

function retryableEventFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): RetryableEventChannel {
  if (
    row.tenant_id !== tenantId ||
    !positiveInteger(row.id) ||
    !nullableString(row.event_key) ||
    !nullableString(row.claim_token) ||
    (row.delivery_state !== "pending" && row.delivery_state !== "delivered") ||
    !positiveInteger(row.alert_rule_id) ||
    !nullableString(row.domain) ||
    typeof row.event_type !== "string" ||
    !severity(row.severity) ||
    !nullableString(row.detail) ||
    (row.created_at !== undefined && typeof row.created_at !== "string") ||
    typeof row.rule_type !== "string" ||
    typeof row.config_json !== "string" ||
    typeof row.channel_id !== "string" ||
    !positiveInteger(row.attempt_number) ||
    !nullableString(row.at) ||
    !nullableAttemptOutcome(row.outcome) ||
    !nullableStatusCode(row.status_code) ||
    !nullableString(row.attempt_detail === undefined ? null : row.attempt_detail) ||
    (row.another_channel_delivered !== 0 && row.another_channel_delivered !== 1)
  ) {
    throw new Error("retryable alert query returned an invalid row");
  }
  const config: unknown = JSON.parse(row.config_json);
  const dedupeWindowSeconds =
    isRecord(config) &&
    typeof config.dedupeWindowSeconds === "number" &&
    Number.isSafeInteger(config.dedupeWindowSeconds) &&
    config.dedupeWindowSeconds >= 0
      ? config.dedupeWindowSeconds
      : 0;
  return {
    eventId: row.id,
    eventKey: row.event_key,
    claimToken: row.claim_token,
    deliveryState: row.delivery_state,
    request: {
      tenantId,
      ruleId: row.alert_rule_id,
      ruleType: row.rule_type,
      eventKey: row.event_key,
      policyDomain: row.domain,
      eventType: row.event_type,
      severity: row.severity,
      detail: row.detail,
      delivery: "immediate",
      channelIds: [row.channel_id],
      dedupeWindowSeconds,
    },
    channelId: row.channel_id,
    attemptNumber: row.attempt_number,
    lastAttemptAt: row.at,
    lastOutcome: row.outcome,
    lastStatusCode: (row.status_code ?? null) as number | null,
    lastDetail: (row.attempt_detail ?? null) as string | null,
    ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}),
    anotherChannelDelivered: row.another_channel_delivered === 1,
  };
}

function pendingDigestFromRow(row: Record<string, unknown>, tenantId: string): PendingAlertDigest {
  if (
    row.tenant_id !== tenantId ||
    typeof row.digest_id !== "string" ||
    typeof row.channel_id !== "string" ||
    typeof row.period_start !== "string" ||
    typeof row.period_end !== "string" ||
    typeof row.attempt_number !== "number" ||
    !Number.isSafeInteger(row.attempt_number) ||
    row.attempt_number < 0 ||
    !nullableString(row.at) ||
    !nullableAttemptOutcome(row.outcome) ||
    !nullableStatusCode(row.status_code) ||
    !nullableString(row.detail === undefined ? null : row.detail)
  ) {
    throw new Error("pending digest query returned an invalid row");
  }
  return {
    digestId: row.digest_id,
    channelId: row.channel_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    attemptNumber: row.attempt_number,
    lastAttemptAt: row.at,
    lastOutcome: row.outcome,
    lastStatusCode: (row.status_code ?? null) as number | null,
    lastDetail: (row.detail ?? null) as string | null,
  };
}

function openDigestFromRow(row: Record<string, unknown>, tenantId: string): OpenAlertDigest {
  if (
    row.tenant_id !== tenantId ||
    typeof row.digest_id !== "string" ||
    typeof row.channel_id !== "string" ||
    typeof row.period_start !== "string"
  ) {
    throw new Error("open digest query returned an invalid row");
  }
  return {
    digestId: row.digest_id,
    channelId: row.channel_id,
    periodStart: row.period_start,
  };
}

function digestBaseFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): Omit<FrozenAlertDigest, "members"> {
  if (
    row.tenant_id !== tenantId ||
    typeof row.digest_id !== "string" ||
    typeof row.channel_id !== "string" ||
    typeof row.period_start !== "string" ||
    typeof row.period_end !== "string"
  ) {
    throw new Error("digest query returned an invalid row");
  }
  return {
    digestId: row.digest_id,
    channelId: row.channel_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    attemptNumber: 0,
    lastAttemptAt: null,
    lastOutcome: null,
  };
}

function digestMemberFromRow(row: Record<string, unknown>, tenantId: string): AlertDigestMember {
  if (
    row.tenant_id !== tenantId ||
    !positiveInteger(row.id) ||
    typeof row.rule_type !== "string" ||
    !nullableString(row.domain) ||
    typeof row.event_type !== "string" ||
    !severity(row.severity) ||
    !nullableString(row.detail) ||
    typeof row.created_at !== "string"
  ) {
    throw new Error("digest member query returned an invalid row");
  }
  return {
    eventId: row.id,
    ruleType: row.rule_type,
    policyDomain: row.domain,
    eventType: row.event_type,
    severity: row.severity,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

function groupByEvent(
  values: readonly RetryableEventChannel[],
): Map<number, RetryableEventChannel[]> {
  const grouped = new Map<number, RetryableEventChannel[]>();
  for (const value of values) {
    const group = grouped.get(value.eventId) ?? [];
    group.push(value);
    grouped.set(value.eventId, group);
  }
  return grouped;
}

async function safeDeliver(
  operation: () => Promise<AlertDeliveryResult>,
): Promise<AlertDeliveryResult> {
  try {
    return await operation();
  } catch (error: unknown) {
    return {
      outcome: "retryable-failure",
      statusCode: null,
      detail: error instanceof Error ? error.message : "Delivery failed.",
    };
  }
}

function retryDelayMs(previousAttemptNumber: number, rateLimited = false): number {
  const baseDelay = RETRY_BASE_MS * 2 ** Math.max(0, previousAttemptNumber - 1);
  return rateLimited ? Math.max(baseDelay, RATE_LIMIT_RETRY_DELAY_MS) : baseDelay;
}

function capacityDeferralExpired(createdAt: string | undefined, now: Date): boolean {
  if (createdAt === undefined) return false;
  const startedAt = Date.parse(createdAt);
  return Number.isFinite(startedAt) && now.getTime() - startedAt >= MAX_CAPACITY_DEFERRAL_MS;
}

function earliest(current: number | null, candidate: number): number {
  return current === null ? candidate : Math.min(current, candidate);
}

function requiredTenant(value: string): string {
  return requiredValue(value, "tenant id");
}

function requiredValue(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${name} is required`);
  return normalized;
}

function validTimestamp(value: string, name: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw new Error(`${name} is invalid`);
  return value;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function nullableStatusCode(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

function severity(value: unknown): value is AlertSeverity {
  return value === "critical" || value === "warn" || value === "info";
}

function nullableAttemptOutcome(value: unknown): value is AlertAttemptOutcome | null {
  return (
    value === null ||
    value === "delivered" ||
    value === "retryable-failure" ||
    value === "permanent-failure"
  );
}

function deadlineReached(now: Date, deadlineAt: number | undefined): boolean {
  return deadlineAt !== undefined && now.getTime() >= deadlineAt - 1_000;
}

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
