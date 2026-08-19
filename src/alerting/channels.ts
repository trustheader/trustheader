import { defaultFetch } from '../shared/fetcher';
import type { AlertChannelKind } from '../api/alerts';
import type { AlertDispatchRequest } from './engine';
import type { AlertAttemptOutcome } from './repository';
import type { AlertDeliveryAttempt } from './repository';
import { isValidAlertChannelTarget } from './channel-target';

export interface AlertChannelTarget {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly enabled: boolean;
  readonly target: string;
}

export interface AlertChannelTargetStore {
  find(tenantId: string, channelId: string): Promise<AlertChannelTarget | null>;
}

export interface AlertChannelQuery {
  readonly sql: string;
  readonly params: readonly string[];
}

export interface AlertChannelDatabase {
  first(query: AlertChannelQuery): Promise<Record<string, unknown> | null>;
}

export function createD1AlertChannelDatabase(
  database: D1Database,
): AlertChannelDatabase {
  return {
    first(query) {
      return database
        .prepare(query.sql)
        .bind(...query.params)
        .first();
    },
  };
}

export function createAlertChannelTargetStore(
  database: AlertChannelDatabase,
): AlertChannelTargetStore {
  return {
    async find(tenantId, channelId) {
      const tenant = tenantId.trim();
      if (tenant === '' || channelId.trim() === '') {
        throw new Error('alert channel lookup is invalid');
      }
      const row = await database.first({
        sql: `
          SELECT tenant_id, channel_id, kind, enabled, target
          FROM alert_channel
          WHERE tenant_id = ? AND channel_id = ?
        `,
        params: [tenant, channelId],
      });
      if (row === null) return null;
      if (row.tenant_id !== tenant) {
        throw new Error('alert channel lookup crossed its tenant boundary');
      }
      if (
        row.channel_id !== channelId ||
        !isChannelKind(row.kind) ||
        (row.enabled !== 0 && row.enabled !== 1) ||
        typeof row.target !== 'string' ||
        row.target.trim() === ''
      ) {
        throw new Error('alert channel lookup returned an invalid row');
      }
      return {
        channelId,
        kind: row.kind,
        enabled: row.enabled === 1,
        target: row.target,
      };
    },
  };
}

export interface AlertChannelDeliveryResult {
  readonly outcome: AlertAttemptOutcome;
  readonly statusCode: number | null;
  readonly detail: string | null;
}

export interface AlertChannelTestAttemptStore {
  appendAttempt(
    tenantId: string,
    attempt: AlertDeliveryAttempt,
  ): Promise<AlertDeliveryAttempt>;
}

export function createAlertChannelTestDelivery(options: {
  readonly delivery: ReturnType<typeof createAlertChannelDelivery>;
  readonly attempts: AlertChannelTestAttemptStore;
  readonly now?: () => Date;
  readonly id?: () => string;
}) {
  const now = options.now ?? (() => new Date());
  const id = options.id ?? (() => crypto.randomUUID());
  return {
    async test(
      tenantId: string,
      channel: { readonly channelId: string },
    ): Promise<AlertDeliveryAttempt> {
      const synthetic: AlertDispatchRequest = {
        tenantId,
        ruleId: 1,
        ruleType: 'channel-test',
        eventKey: null,
        policyDomain: null,
        eventType: 'channel-test',
        severity: 'info',
        detail: 'Synthetic TrustHeader channel test.',
        delivery: 'immediate',
        channelIds: [channel.channelId],
        dedupeWindowSeconds: 0,
      };
      let result: AlertChannelDeliveryResult;
      try {
        result = await options.delivery.deliver(channel.channelId, synthetic);
      } catch {
        result = {
          outcome: 'retryable-failure',
          statusCode: null,
          detail: 'Channel test delivery failed.',
        };
      }
      return options.attempts.appendAttempt(tenantId, {
        attemptId: id(),
        eventId: null,
        digestId: null,
        channelId: channel.channelId,
        attemptNumber: 1,
        at: now().toISOString(),
        ...result,
      });
    },
  };
}

type EmailBinding = Pick<SendEmail, 'send'>;

export function createAlertChannelDelivery(options: {
  readonly channels: AlertChannelTargetStore;
  readonly email: EmailBinding;
  readonly emailFrom: string;
  readonly request?: typeof fetch;
  readonly timeoutMs?: number;
}) {
  const request = options.request ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error('alert channel timeout is invalid');
  }
  if (options.emailFrom.trim() === '') {
    throw new Error('alert email sender is required');
  }
  return {
    async deliver(
      channelId: string,
      event: AlertDispatchRequest,
    ): Promise<AlertChannelDeliveryResult> {
      const channel = await options.channels.find(event.tenantId, channelId);
      if (channel === null) {
        return permanent(`Alert channel ${channelId} does not exist.`);
      }
      if (!channel.enabled) {
        return permanent(`Alert channel ${channelId} is disabled.`);
      }
      if (!isValidAlertChannelTarget(channel.kind, channel.target)) {
        return permanent(`Alert channel ${channelId} has an unsafe target.`);
      }
      if (channel.kind === 'email') {
        try {
          await options.email.send({
            from: options.emailFrom,
            to: channel.target,
            subject: `TrustHeader: ${event.eventType}`,
            text: alertEmailText(event),
          });
          return { outcome: 'delivered', statusCode: null, detail: null };
        } catch {
          return {
            outcome: 'retryable-failure',
            statusCode: null,
            detail: 'Email delivery failed.',
          };
        }
      }
      if (channel.kind === 'slack' || channel.kind === 'teams') {
        return permanent(
          `Alert channel kind ${channel.kind} is not supported yet.`,
        );
      }
      try {
        const response = await request(channel.target, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(webhookPayload(event)),
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) {
          return {
            outcome: 'delivered',
            statusCode: response.status,
            detail: null,
          };
        }
        const detail = `Channel returned HTTP ${String(response.status)}.`;
        return {
          outcome: retryableStatus(response.status)
            ? 'retryable-failure'
            : 'permanent-failure',
          statusCode: response.status,
          detail,
        };
      } catch {
        return {
          outcome: 'retryable-failure',
          statusCode: null,
          detail: 'Channel request failed.',
        };
      }
    },
  };
}

function webhookPayload(event: AlertDispatchRequest) {
  return {
    product: 'TrustHeader',
    eventType: event.eventType,
    severity: event.severity,
    policyDomain: event.policyDomain,
    detail: event.detail,
  };
}

function alertEmailText(event: AlertDispatchRequest): string {
  return [
    'TrustHeader alert',
    '',
    `Severity: ${event.severity}`,
    `Event: ${event.eventType}`,
    event.policyDomain === null
      ? 'Scope: All monitored domains'
      : `Domain: ${event.policyDomain}`,
    event.detail === null ? null : `Detail: ${event.detail}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function permanent(detail: string): AlertChannelDeliveryResult {
  return { outcome: 'permanent-failure', statusCode: null, detail };
}

function isChannelKind(value: unknown): value is AlertChannelKind {
  return (
    value === 'webhook' ||
    value === 'email' ||
    value === 'slack' ||
    value === 'teams'
  );
}
