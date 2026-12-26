import type { AlertChannelKind } from "../api/alerts";
import { defaultFetch } from "../shared/fetcher";
import { isApprovedAlertChannelTarget } from "./channels/approval";
import type { ChatChannelCeiling } from "./channels/channel-ceiling";
import {
  type ChannelRateLimit,
  createChannelRateLimiter,
  DEFAULT_CHANNEL_RATE_LIMIT,
} from "./channels/rate-limit";
import { signWebhookPayload, stableJson } from "./channels/signature";
import { renderSlackAlert, renderSlackDigest, type SlackWebhookPayload } from "./channels/slack";
import { renderTeamsAlert, renderTeamsDigest, type TeamsWorkflowPayload } from "./channels/teams";
import {
  deliveryIdempotencyKey,
  parseStoredCustomHeaders,
  type WebhookCustomHeader,
  webhookRequestHeaders,
} from "./channels/webhook-delivery";
import { type AlertDeliveryResult, recordedResult } from "./delivery-attempt";
import type { EmailLinks } from "./email-templates";
import {
  alertEmailLinks,
  renderAlertDispatchEmail,
  renderDailyDigestEmail,
} from "./email-templates";
import type { AlertDispatchRequest } from "./engine";
import type { FrozenAlertDigest } from "./maintenance";
import type { AlertDeliveryAttempt, NewAlertDeliveryAttempt } from "./repository";

export { isValidAlertChannelTarget } from "./channels/target";

export interface AlertChannelTarget {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly enabled: boolean;
  readonly target: string;
  readonly customHeaders?: readonly WebhookCustomHeader[];
  readonly destinationVersion?: number;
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

export function createD1AlertChannelDatabase(database: D1Database): AlertChannelDatabase {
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
      if (tenant === "" || channelId.trim() === "") {
        throw new Error("alert channel lookup is invalid");
      }
      const row = await database.first({
        sql: `
          SELECT tenant_id, channel_id, kind, enabled, target, custom_headers_json,
                 destination_version
          FROM alert_channel
          WHERE tenant_id = ? AND channel_id = ?
        `,
        params: [tenant, channelId],
      });
      if (row === null) return null;
      if (row.tenant_id !== tenant) {
        throw new Error("alert channel lookup crossed its tenant boundary");
      }
      const destinationVersion = row.destination_version;
      if (
        row.channel_id !== channelId ||
        !isChannelKind(row.kind) ||
        (row.enabled !== 0 && row.enabled !== 1) ||
        typeof row.target !== "string" ||
        row.target.trim() === "" ||
        typeof row.custom_headers_json !== "string" ||
        (destinationVersion !== undefined &&
          (typeof destinationVersion !== "number" ||
            !Number.isSafeInteger(destinationVersion) ||
            destinationVersion < 1))
      ) {
        throw new Error("alert channel lookup returned an invalid row");
      }
      return {
        channelId,
        kind: row.kind,
        enabled: row.enabled === 1,
        target: row.target,
        customHeaders: parseStoredCustomHeaders(row.custom_headers_json),
        ...(destinationVersion === undefined ? {} : { destinationVersion }),
      };
    },
  };
}

/** Versioned JSON shape sent to a generic webhook before HMAC signing. */
export interface AlertWebhookEventPayload {
  readonly schemaVersion: 1;
  readonly product: "TrustHeader";
  readonly destination: "webhook";
  /** Stable identity for idempotency across retries of one persisted event. */
  readonly notificationId: string;
  /** Null only for a parentless channel test; notificationId remains unique. */
  readonly eventId: number | null;
  readonly ruleType: string;
  readonly eventType: string;
  readonly severity: AlertDispatchRequest["severity"];
  readonly policyDomain: string | null;
  readonly detail: string | null;
  readonly alertUrl: string;
}

export interface AlertWebhookDigestPayload {
  readonly schemaVersion: 1;
  readonly product: "TrustHeader";
  readonly destination: "webhook";
  readonly notificationType: "daily-digest";
  /** Stable identity for idempotency across retries of one frozen digest. */
  readonly notificationId: string;
  readonly digestId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly alertUrl: string;
  readonly members: readonly {
    readonly eventId: number;
    readonly ruleType: string;
    readonly policyDomain: string | null;
    readonly eventType: string;
    readonly severity: AlertDispatchRequest["severity"];
    readonly detail: string | null;
    readonly createdAt: string;
  }[];
}

export type AlertNotificationIdentity =
  { readonly eventId: number } | { readonly eventId: null; readonly notificationId: string };

export interface AlertChannelTestAttemptStore {
  appendAttempt(tenantId: string, attempt: NewAlertDeliveryAttempt): Promise<AlertDeliveryAttempt>;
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
        ruleType: "channel-test",
        eventKey: null,
        policyDomain: null,
        eventType: "channel-test",
        severity: "info",
        detail: "Synthetic TrustHeader delivery channel test.",
        delivery: "immediate",
        channelIds: [channel.channelId],
        dedupeWindowSeconds: 0,
      };
      const attemptId = id();
      let result: AlertDeliveryResult;
      try {
        result = await options.delivery.deliver(channel.channelId, synthetic, {
          eventId: null,
          notificationId: `channel-test:${attemptId}`,
        });
      } catch {
        result = {
          outcome: "retryable-failure",
          statusCode: null,
          detail: "Delivery channel test failed.",
        };
      }
      return options.attempts.appendAttempt(tenantId, {
        attemptId,
        eventId: null,
        digestId: null,
        channelId: channel.channelId,
        idempotencyKey: deliveryIdempotencyKey({
          testId: attemptId,
          channelId: channel.channelId,
        }),
        attemptNumber: 1,
        at: now().toISOString(),
        ...recordedResult(result),
      });
    },
  };
}

type EmailBinding = Pick<SendEmail, "send">;

/**
 * Relay delivery stays inside the alert-channel sending boundary so sender and
 * destination validation cannot be bypassed before the Email binding applies
 * its configured destination allowlist.
 */
export function createAlertChannelRelayMailer(options: {
  readonly email: EmailBinding;
  readonly emailFrom: string;
}) {
  const emailFrom = options.emailFrom.trim().toLowerCase();
  if (!isApprovedAlertChannelTarget("email", emailFrom, new Set())) {
    throw new Error("Relay sender is not configured safely.");
  }
  return {
    fromAddress: emailFrom,
    async send(input: {
      readonly from: string;
      readonly to: string;
      readonly subject: string;
      readonly text: string;
    }): Promise<{ readonly messageId: string }> {
      if (input.from.trim().toLowerCase() !== emailFrom) {
        throw new Error("Relay sender is outside the configured sending identity.");
      }
      const to = input.to.trim().toLowerCase();
      if (!isApprovedAlertChannelTarget("email", to, new Set())) {
        throw new Error("Relay destination is invalid.");
      }
      return options.email.send({
        from: emailFrom,
        to,
        subject: input.subject,
        text: input.text,
      });
    },
  };
}

export function createAlertChannelDelivery(options: {
  readonly channels: AlertChannelTargetStore;
  readonly email: EmailBinding;
  readonly emailFrom: string;
  readonly emailLinks?: EmailLinks;
  readonly request?: typeof fetch;
  readonly timeoutMs?: number;
  /** The configured key used for generic webhook HMAC signatures. */
  readonly webhookSigningSecret?: string;
  /** Application URL; chat actions require absolute HTTPS and otherwise omit it. */
  readonly alertHref?: string;
  readonly now?: () => Date;
  readonly rateLimit?: ChannelRateLimit;
  /** Durable per-tenant chat ceiling; local damping remains an optimization. */
  readonly chatCeiling?: ChatChannelCeiling;
  /** Exact approved hosts for enabled webhook and chat channels. */
  readonly approvedExternalHosts: ReadonlySet<string>;
}) {
  const request = options.request ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error("alert channel timeout is invalid");
  }
  const alertHref = normalizedAlertHref(options.alertHref);
  const chatAlertHref = absoluteHttpsAlertHref(options.alertHref);
  const webhookSigningSecret = normalizedWebhookSigningSecret(options.webhookSigningSecret);
  const now = options.now ?? (() => new Date());
  const chatRateLimiter = createChannelRateLimiter(options.rateLimit);
  return {
    async deliver(
      channelId: string,
      event: AlertDispatchRequest,
      identity: AlertNotificationIdentity,
    ): Promise<AlertDeliveryResult> {
      const channel = await options.channels.find(event.tenantId, channelId);
      if (channel === null) {
        return permanent(`Delivery channel ${channelId} does not exist.`);
      }
      const deliverToChannel = async (): Promise<AlertDeliveryResult> => {
        if (!channel.enabled) {
          return permanent(`Delivery channel ${channelId} is disabled.`);
        }
        if (
          !isApprovedAlertChannelTarget(channel.kind, channel.target, options.approvedExternalHosts)
        ) {
          return permanent(`Delivery channel ${channelId} has an unsafe target.`);
        }
        if (channel.kind === "email") {
          if (options.emailFrom.trim() === "") {
            return permanent("Alert notification sender is not configured safely.");
          }
          const rendered = renderAlertDispatchEmail(
            event,
            options.emailLinks ??
              alertEmailLinks(
                alertHref,
                event.eventType === "channel-test" ? "channels" : "history",
              ),
          );
          try {
            await options.email.send({
              from: options.emailFrom,
              to: channel.target,
              subject: rendered.subject,
              html: rendered.html,
              text: rendered.text,
            });
            return { outcome: "delivered", statusCode: null, detail: null };
          } catch (error: unknown) {
            return emailFailure(error);
          }
        }
        if (channel.kind === "slack" || channel.kind === "teams") {
          const ceiling = await reserveChatSlot({
            channelId: channel.channelId,
            localKey: `${event.tenantId}:${channel.channelId}`,
            local: chatRateLimiter,
            ceiling: options.chatCeiling,
            nowMs: now().getTime(),
          });
          if (ceiling !== "allowed") return withheld(channel.kind, ceiling);
          const payload =
            channel.kind === "slack"
              ? withOptionalSlackLink((href) => renderSlackAlert(event, href), chatAlertHref)
              : withOptionalTeamsLink((href) => renderTeamsAlert(event, href), chatAlertHref);
          return postJson({
            request,
            target: channel.target,
            body: stableJson(payload),
            timeoutMs,
            signingSecret: undefined,
            sign: false,
          });
        }
        return postJson({
          request,
          target: channel.target,
          body: stableJson(createAlertWebhookPayload(event, alertHref, identity)),
          timeoutMs,
          signingSecret: webhookSigningSecret,
          sign: true,
          customHeaders: channel.customHeaders ?? [],
          idempotencyKey:
            identity.eventId === null
              ? deliveryIdempotencyKey({
                  testId: identity.notificationId.replace(/^channel-test:/u, ""),
                  channelId: channel.channelId,
                })
              : deliveryIdempotencyKey({
                  eventId: identity.eventId,
                  channelId: channel.channelId,
                }),
        });
      };
      return withDestinationVersion(await deliverToChannel(), channel.destinationVersion);
    },
  };
}

export function createAlertDigestDelivery(options: {
  readonly channels: AlertChannelTargetStore;
  readonly email: EmailBinding;
  readonly emailFrom: string;
  readonly emailLinks?: EmailLinks;
  readonly tenantId: string;
  readonly request?: typeof fetch;
  readonly timeoutMs?: number;
  readonly webhookSigningSecret?: string;
  readonly alertHref?: string;
  readonly now?: () => Date;
  readonly rateLimit?: ChannelRateLimit;
  /** Durable per-tenant chat ceiling; local damping remains an optimization. */
  readonly chatCeiling?: ChatChannelCeiling;
  /** Exact approved hosts for enabled webhook and chat channels. */
  readonly approvedExternalHosts: ReadonlySet<string>;
}) {
  const request = options.request ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error("alert channel timeout is invalid");
  }
  const alertHref = normalizedAlertHref(options.alertHref);
  const chatAlertHref = absoluteHttpsAlertHref(options.alertHref);
  const webhookSigningSecret = normalizedWebhookSigningSecret(options.webhookSigningSecret);
  const now = options.now ?? (() => new Date());
  const chatRateLimiter = createChannelRateLimiter(options.rateLimit);
  return {
    async deliver(digest: FrozenAlertDigest): Promise<AlertDeliveryResult> {
      const channel = await options.channels.find(options.tenantId, digest.channelId);
      if (channel === null) {
        return permanent(`Delivery channel ${digest.channelId} does not exist.`);
      }
      const deliverToChannel = async (): Promise<AlertDeliveryResult> => {
        if (!channel.enabled) {
          return permanent(`Delivery channel ${digest.channelId} is disabled.`);
        }
        if (
          !isApprovedAlertChannelTarget(channel.kind, channel.target, options.approvedExternalHosts)
        ) {
          return permanent(`Delivery channel ${digest.channelId} has an unsafe target.`);
        }
        if (channel.kind === "email") {
          if (options.emailFrom.trim() === "") {
            return permanent("Alert notification sender is not configured safely.");
          }
          const rendered = renderDailyDigestEmail(
            digest,
            options.emailLinks ?? alertEmailLinks(alertHref),
          );
          try {
            await options.email.send({
              from: options.emailFrom,
              to: channel.target,
              subject: rendered.subject,
              html: rendered.html,
              text: rendered.text,
            });
            return { outcome: "delivered", statusCode: null, detail: null };
          } catch (error: unknown) {
            return emailFailure(error);
          }
        }
        if (channel.kind === "slack" || channel.kind === "teams") {
          const ceiling = await reserveChatSlot({
            channelId: channel.channelId,
            localKey: `${options.tenantId}:${channel.channelId}`,
            local: chatRateLimiter,
            ceiling: options.chatCeiling,
            nowMs: now().getTime(),
          });
          if (ceiling !== "allowed") return withheld(channel.kind, ceiling);
          const payload =
            channel.kind === "slack"
              ? withOptionalSlackLink((href) => renderSlackDigest(digest, href), chatAlertHref)
              : withOptionalTeamsLink((href) => renderTeamsDigest(digest, href), chatAlertHref);
          return postJson({
            request,
            target: channel.target,
            body: stableJson(payload),
            timeoutMs,
            signingSecret: undefined,
            sign: false,
          });
        }
        return postJson({
          request,
          target: channel.target,
          body: stableJson(createAlertWebhookDigestPayload(digest, alertHref)),
          timeoutMs,
          signingSecret: webhookSigningSecret,
          sign: true,
          customHeaders: channel.customHeaders ?? [],
          idempotencyKey: deliveryIdempotencyKey({
            digestId: digest.digestId,
            channelId: channel.channelId,
          }),
        });
      };
      return withDestinationVersion(await deliverToChannel(), channel.destinationVersion);
    },
  };
}

export function createAlertWebhookPayload(
  event: AlertDispatchRequest,
  alertHref: string,
  identity: AlertNotificationIdentity,
): AlertWebhookEventPayload {
  const eventId = validEventIdentity(identity);
  return {
    schemaVersion: 1,
    product: "TrustHeader",
    destination: "webhook",
    notificationId:
      identity.eventId === null ? identity.notificationId : `event:${String(identity.eventId)}`,
    eventId,
    ruleType: event.ruleType,
    eventType: event.eventType,
    severity: event.severity,
    policyDomain: event.policyDomain,
    detail: event.detail,
    alertUrl: alertHref,
  };
}

export function createAlertWebhookDigestPayload(
  digest: FrozenAlertDigest,
  alertHref: string,
): AlertWebhookDigestPayload {
  return {
    schemaVersion: 1,
    product: "TrustHeader",
    destination: "webhook",
    notificationType: "daily-digest",
    notificationId: `digest:${digest.digestId}`,
    digestId: digest.digestId,
    periodStart: digest.periodStart,
    periodEnd: digest.periodEnd,
    alertUrl: alertHref,
    members: digest.members.map((member) => ({
      eventId: member.eventId,
      ruleType: member.ruleType,
      policyDomain: member.policyDomain,
      eventType: member.eventType,
      severity: member.severity,
      detail: member.detail,
      createdAt: member.createdAt,
    })),
  };
}

function validEventIdentity(identity: AlertNotificationIdentity): number | null {
  if (identity.eventId === null) {
    if (identity.notificationId.trim() === "") {
      throw new Error("alert notification identity is invalid");
    }
    return null;
  }
  if (!Number.isSafeInteger(identity.eventId) || identity.eventId <= 0) {
    throw new Error("alert notification identity is invalid");
  }
  return identity.eventId;
}

async function postJson(options: {
  readonly request: typeof fetch;
  readonly target: string;
  readonly body: string;
  readonly timeoutMs: number;
  readonly signingSecret: string | undefined;
  readonly sign: boolean;
  readonly customHeaders?: readonly WebhookCustomHeader[];
  readonly idempotencyKey?: string;
}): Promise<AlertDeliveryResult> {
  let headers = new Headers({ "content-type": "application/json" });
  if (options.sign) {
    if (options.signingSecret === undefined) {
      return permanent("Webhook signing is not configured.");
    }
    try {
      const signature = await signWebhookPayload(options.body, options.signingSecret);
      if (options.idempotencyKey === undefined) {
        return permanent("Webhook idempotency is not configured.");
      }
      headers = webhookRequestHeaders({
        idempotencyKey: options.idempotencyKey,
        signature,
        customHeaders: options.customHeaders ?? [],
      });
    } catch {
      return {
        outcome: "retryable-failure",
        statusCode: null,
        detail: "Webhook signing failed.",
      };
    }
  }
  try {
    const response = await options.request(options.target, {
      method: "POST",
      headers,
      body: options.body,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (response.ok) {
      return {
        outcome: "delivered",
        statusCode: response.status,
        detail: null,
      };
    }
    const detail = `Delivery channel returned HTTP ${String(response.status)}.`;
    return {
      outcome: retryableStatus(response.status) ? "retryable-failure" : "permanent-failure",
      statusCode: response.status,
      detail,
    };
  } catch (error: unknown) {
    if (isCloudflareError1024(error)) {
      return {
        outcome: "permanent-failure",
        statusCode: null,
        detail: "Cloudflare error 1024: destination is not reachable from this runtime.",
      };
    }
    return {
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Delivery channel request failed.",
    };
  }
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isCloudflareError1024(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly message?: unknown;
  };
  if (candidate.code === 1024 || candidate.code === "1024") return true;
  return (
    typeof candidate.message === "string" &&
    /\b1024\b/u.test(candidate.message) &&
    /cloudflare|subrequest|destination/u.test(candidate.message)
  );
}

function channelName(kind: "slack" | "teams"): "Slack" | "Microsoft Teams" {
  return kind === "slack" ? "Slack" : "Microsoft Teams";
}

async function reserveChatSlot(options: {
  readonly channelId: string;
  readonly localKey: string;
  readonly local: ReturnType<typeof createChannelRateLimiter>;
  readonly ceiling: ChatChannelCeiling | undefined;
  readonly nowMs: number;
}): Promise<"allowed" | "suppressed" | "unavailable" | "unconfigured"> {
  if (options.ceiling === undefined) return "unconfigured";
  if (!options.local.canAllow(options.localKey, options.nowMs)) {
    return "suppressed";
  }
  try {
    const reserved =
      options.local.maxPerWindow === DEFAULT_CHANNEL_RATE_LIMIT.maxPerWindow
        ? await options.ceiling.reserve(options.channelId, options.local.windowMs)
        : await options.ceiling.reserve(
            options.channelId,
            options.local.windowMs,
            options.local.maxPerWindow,
          );
    if (!reserved) return "suppressed";
    // The durable coordinator is authoritative across isolates. This local
    // commit is a best-effort hot-isolate damper and occurs only after a
    // successful durable reservation.
    return options.local.allow(options.localKey, options.nowMs) ? "allowed" : "suppressed";
  } catch {
    return "unavailable";
  }
}

function normalizedAlertHref(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized === undefined || normalized === "" ? "/alerts" : normalized;
}

function normalizedWebhookSigningSecret(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

function absoluteHttpsAlertHref(value: string | undefined): string | null {
  const normalized = value?.trim();
  if (normalized === undefined || normalized === "") return null;
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === ""
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

function withOptionalSlackLink(
  render: (alertHref: string) => SlackWebhookPayload,
  alertHref: string | null,
): SlackWebhookPayload {
  const payload = render(alertHref ?? "");
  if (alertHref !== null) return payload;
  return {
    ...payload,
    text: payload.text.replace(/ Open in TrustHeader:.*$/u, ""),
    blocks: payload.blocks.filter(
      (block) =>
        block.type !== "actions" &&
        block.text?.text.includes("|Open in TrustHeader alerts>") !== true,
    ),
  };
}

function withOptionalTeamsLink(
  render: (alertHref: string) => TeamsWorkflowPayload,
  alertHref: string | null,
): TeamsWorkflowPayload {
  const payload = render(alertHref ?? "");
  if (alertHref !== null) return payload;
  return {
    ...payload,
    attachments: payload.attachments.map((attachment) => ({
      ...attachment,
      content: { ...attachment.content, actions: [] },
    })),
  };
}

function withheld(
  kind: "slack" | "teams",
  ceiling: "suppressed" | "unavailable" | "unconfigured",
): AlertDeliveryResult {
  const notifications = `${channelName(kind)} notifications are`;
  if (ceiling === "unconfigured") {
    return permanent(
      `${notifications} disabled because the durable rate ceiling is not configured.`,
    );
  }
  return {
    outcome: "deferred",
    statusCode: null,
    detail:
      ceiling === "suppressed"
        ? `${notifications} rate limited; retry will be coordinated.`
        : `${notifications} deferred because the durable rate ceiling is unavailable; retry will be coordinated.`,
  };
}

function permanent(detail: string): AlertDeliveryResult {
  return { outcome: "permanent-failure", statusCode: null, detail };
}

function emailFailure(error: unknown): AlertDeliveryResult {
  const code = emailErrorCode(error);
  if (code === "E_RECIPIENT_NOT_ALLOWED") {
    return permanent("Email recipient is not permitted by the send binding.");
  }
  if (code === "E_RECIPIENT_SUPPRESSED") {
    return permanent("Email recipient is suppressed by the delivery service.");
  }
  if (
    code === "E_VALIDATION_ERROR" ||
    code === "E_FIELD_MISSING" ||
    code === "E_TOO_MANY_RECIPIENTS" ||
    code === "E_TOO_MANY_ATTACHMENTS" ||
    code === "E_SENDER_NOT_VERIFIED" ||
    code === "E_SENDER_DOMAIN_NOT_AVAILABLE" ||
    code === "E_CONTENT_TOO_LARGE" ||
    code === "E_HEADER_NOT_ALLOWED"
  ) {
    return permanent("Email delivery configuration was rejected.");
  }
  if (code === "E_DAILY_LIMIT_EXCEEDED") {
    return {
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Email delivery daily volume limit was reached.",
    };
  }
  if (code === "E_RATE_LIMIT_EXCEEDED") {
    return {
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Email delivery rate limit was reached.",
    };
  }
  return {
    outcome: "retryable-failure",
    statusCode: null,
    detail: "Email delivery failed.",
  };
}

function emailErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  return typeof error.code === "string" ? error.code : null;
}

function isChannelKind(value: unknown): value is AlertChannelKind {
  return value === "webhook" || value === "email" || value === "slack" || value === "teams";
}

function withDestinationVersion(
  result: AlertDeliveryResult,
  destinationVersion: number | undefined,
): AlertDeliveryResult {
  return destinationVersion === undefined ? result : { ...result, destinationVersion };
}
