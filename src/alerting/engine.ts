import type { AlertSeverity } from '../shared/types';

export type AlertDeliveryMode = 'immediate' | 'digest';

export interface AlertRuleConfigV1 {
  readonly configVersion: 1;
  readonly delivery: AlertDeliveryMode;
  readonly scope: 'all' | readonly string[];
  readonly channelIds: readonly string[];
  readonly threshold: number;
  readonly evaluationIntervalSeconds: number;
  readonly dedupeWindowSeconds: number;
  readonly baselineWindowDays: number | null;
  readonly comparisonWindowDays: number | null;
  readonly suppressions: readonly AlertSuppression[];
  readonly parameters: Readonly<Record<string, string | number | boolean>>;
}

type AttemptOutcome = 'delivered' | 'retryable-failure' | 'permanent-failure';

export interface AlertDispatchRequest {
  readonly tenantId: string;
  readonly ruleId: number;
  readonly ruleType: string;
  readonly eventKey: string | null;
  readonly policyDomain: string | null;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly delivery: AlertDeliveryMode;
  readonly channelIds: readonly string[];
  readonly dedupeWindowSeconds: number;
}

export interface AlertDispatchResult {
  readonly state:
    'suppressed' | 'delivered' | 'digested' | 'pending' | 'failed';
  readonly delivered: number;
}

interface DispatchCoordinator {
  claimEvent(
    key: string,
    withinMs: number,
  ): Promise<{
    claimed: boolean;
    claimToken: string | null;
    suppressedUntil: number | null;
  }>;
  confirmEvent(key: string, claimToken: string): Promise<boolean>;
  releaseClaim(key: string, claimToken: string): Promise<boolean>;
  scheduleNextRun(kind: 'alert-evaluation', atEpochMs: number): Promise<void>;
}

interface DispatchStore {
  createImmediateEvent(
    tenantId: string,
    event: {
      ruleId: number;
      eventKey: string | null;
      claimToken: string | null;
      policyDomain: string | null;
      eventType: string;
      severity: AlertSeverity;
      detail: string | null;
      createdAt: string;
      deliveryState: 'pending';
      channelIds: readonly string[];
    },
  ): Promise<{ eventId: number }>;
  createEvent(
    tenantId: string,
    event: {
      ruleId: number;
      eventKey: string | null;
      claimToken: string | null;
      policyDomain: string | null;
      eventType: string;
      severity: AlertSeverity;
      detail: string | null;
      createdAt: string;
      deliveryState: 'pending' | 'digested';
    },
  ): Promise<{ eventId: number }>;
  createDigestedEvent(
    tenantId: string,
    event: {
      ruleId: number;
      eventKey: string | null;
      claimToken: string | null;
      policyDomain: string | null;
      eventType: string;
      severity: AlertSeverity;
      detail: string | null;
      createdAt: string;
      deliveryState: 'digested';
      channelIds: readonly string[];
    },
  ): Promise<{ eventId: number }>;
  appendAttempt(
    tenantId: string,
    attempt: {
      attemptId: string;
      eventId: number;
      digestId: null;
      channelId: string;
      attemptNumber: number;
      at: string;
      outcome: AttemptOutcome;
      statusCode: number | null;
      detail: string | null;
    },
  ): Promise<unknown>;
  setEventDeliveryState(
    tenantId: string,
    eventId: number,
    state: 'delivered' | 'failed',
    at: string,
  ): Promise<void>;
}

interface DispatchDelivery {
  deliver(
    channelId: string,
    event: AlertDispatchRequest,
    identity: { readonly eventId: number },
  ): Promise<{
    outcome: AttemptOutcome;
    statusCode: number | null;
    detail: string | null;
  }>;
}

export class AlertEventDispatcher {
  readonly #coordinator: DispatchCoordinator;
  readonly #store: DispatchStore;
  readonly #delivery: DispatchDelivery;
  readonly #now: () => Date;
  readonly #id: () => string;

  constructor(options: {
    coordinator: DispatchCoordinator;
    store: DispatchStore;
    delivery: DispatchDelivery;
    now: () => Date;
    id: () => string;
  }) {
    this.#coordinator = options.coordinator;
    this.#store = options.store;
    this.#delivery = options.delivery;
    this.#now = options.now;
    this.#id = options.id;
  }

  async dispatch(request: AlertDispatchRequest): Promise<AlertDispatchResult> {
    let claimToken: string | null = null;
    if (request.eventKey !== null) {
      const claim = await this.#coordinator.claimEvent(
        request.eventKey,
        request.dedupeWindowSeconds * 1_000,
      );
      if (!claim.claimed) return { state: 'suppressed', delivered: 0 };
      if (claim.claimToken === null)
        throw new Error('claimed event has no token');
      claimToken = claim.claimToken;
    }
    const at = this.#now().toISOString();
    let event: { eventId: number };
    try {
      const write = {
        ruleId: request.ruleId,
        eventKey: request.eventKey,
        claimToken,
        policyDomain: request.policyDomain,
        eventType: request.eventType,
        severity: request.severity,
        detail: request.detail,
        createdAt: at,
        deliveryState:
          request.delivery === 'digest'
            ? ('digested' as const)
            : ('pending' as const),
      };
      event =
        request.delivery === 'digest'
          ? await this.#store.createDigestedEvent(request.tenantId, {
              ...write,
              deliveryState: 'digested',
              channelIds: request.channelIds,
            })
          : await this.#store.createImmediateEvent(request.tenantId, {
              ...write,
              deliveryState: 'pending',
              channelIds: request.channelIds,
            });
    } catch (error: unknown) {
      if (request.eventKey !== null && claimToken !== null) {
        const released = await this.#coordinator.releaseClaim(
          request.eventKey,
          claimToken,
        );
        if (!released)
          throw new Error('alert claim cleanup failed', { cause: error });
      }
      throw error;
    }
    if (request.delivery === 'digest') {
      await this.#confirm(request.eventKey, claimToken);
      return { state: 'digested', delivered: 0 };
    }

    let delivered = 0;
    let retryable = 0;
    for (const channelId of request.channelIds) {
      let result: Awaited<ReturnType<DispatchDelivery['deliver']>>;
      try {
        result = await this.#delivery.deliver(channelId, request, {
          eventId: event.eventId,
        });
      } catch (error: unknown) {
        result = {
          outcome: 'retryable-failure',
          statusCode: null,
          detail: error instanceof Error ? error.message : 'Delivery failed.',
        };
      }
      await this.#store.appendAttempt(request.tenantId, {
        attemptId: this.#id(),
        eventId: event.eventId,
        digestId: null,
        channelId,
        attemptNumber: 1,
        at: this.#now().toISOString(),
        ...result,
      });
      if (result.outcome === 'delivered') delivered += 1;
      if (result.outcome === 'retryable-failure') retryable += 1;
    }
    if (delivered > 0) {
      await this.#store.setEventDeliveryState(
        request.tenantId,
        event.eventId,
        'delivered',
        this.#now().toISOString(),
      );
      await this.#confirm(request.eventKey, claimToken);
      if (retryable > 0) {
        await this.#coordinator.scheduleNextRun(
          'alert-evaluation',
          this.#now().getTime() + 5_000,
        );
      }
      return { state: 'delivered', delivered };
    }
    if (retryable > 0) {
      await this.#coordinator.scheduleNextRun(
        'alert-evaluation',
        this.#now().getTime() + 5_000,
      );
      return { state: 'pending', delivered: 0 };
    }
    await this.#store.setEventDeliveryState(
      request.tenantId,
      event.eventId,
      'failed',
      this.#now().toISOString(),
    );
    await this.#confirm(request.eventKey, claimToken);
    return { state: 'failed', delivered: 0 };
  }

  async #confirm(
    eventKey: string | null,
    claimToken: string | null,
  ): Promise<void> {
    if (eventKey !== null && claimToken !== null) {
      const confirmed = await this.#coordinator.confirmEvent(
        eventKey,
        claimToken,
      );
      if (!confirmed) throw new Error('alert claim confirmation failed');
    }
  }
}

export function parseAlertRuleConfig(
  source: string,
  severity: AlertSeverity,
): AlertRuleConfigV1 {
  const value: unknown = JSON.parse(source);
  if (!isRecord(value)) throw new Error('rule config must be an object');
  if (value.configVersion !== undefined && value.configVersion !== 1) {
    throw new Error('rule config version is unsupported');
  }
  const delivery =
    value.delivery === undefined
      ? severity === 'critical'
        ? 'immediate'
        : 'digest'
      : deliveryMode(value.delivery);
  const scope = parseScope(value.scope);
  const channelSource =
    value.channelIds === undefined ? value.channels : value.channelIds;
  if (!Array.isArray(channelSource)) {
    throw new Error('channelIds must be an array');
  }
  const channelIds = uniqueNonempty(channelSource);
  if (channelIds.length !== channelSource.length) {
    throw new Error('channelIds must be unique nonempty strings');
  }
  if (!Array.isArray(value.suppressions)) {
    throw new Error('suppressions must be an array');
  }
  const parameters = parseParameters(value.parameters);
  return {
    configVersion: 1,
    delivery,
    scope,
    channelIds,
    threshold: finiteNonnegative(value.threshold, 'threshold'),
    evaluationIntervalSeconds: nonnegativeInteger(
      value.evaluationIntervalSeconds,
      'evaluationIntervalSeconds',
    ),
    dedupeWindowSeconds: nonnegativeInteger(
      value.dedupeWindowSeconds,
      'dedupeWindowSeconds',
    ),
    baselineWindowDays: nullableNonnegativeInteger(
      value.baselineWindowDays,
      'baselineWindowDays',
    ),
    comparisonWindowDays: nullableNonnegativeInteger(
      value.comparisonWindowDays,
      'comparisonWindowDays',
    ),
    suppressions: value.suppressions.map(parseSuppression),
    parameters,
  };
}

export interface AlertSuppression {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly domains?: readonly string[];
}

function parseSuppression(value: unknown): AlertSuppression {
  if (!isRecord(value)) throw new Error('suppression must be an object');
  if (typeof value.startsAt !== 'string' || typeof value.endsAt !== 'string') {
    throw new Error('suppression timestamps must be strings');
  }
  const startsAt = Date.parse(value.startsAt);
  const endsAt = Date.parse(value.endsAt);
  if (
    !Number.isFinite(startsAt) ||
    !Number.isFinite(endsAt) ||
    startsAt >= endsAt
  ) {
    throw new Error('suppression window is invalid');
  }
  let domains: readonly string[] | undefined;
  if (value.domains !== undefined) {
    if (!Array.isArray(value.domains)) {
      throw new Error('suppression domains must be an array');
    }
    domains = uniqueNonempty(value.domains);
    if (domains.length !== value.domains.length) {
      throw new Error('suppression domains must be unique nonempty strings');
    }
  }
  return {
    startsAt: new Date(startsAt).toISOString(),
    endsAt: new Date(endsAt).toISOString(),
    ...(domains === undefined ? {} : { domains }),
  };
}

function deliveryMode(value: unknown): AlertDeliveryMode {
  if (value !== 'immediate' && value !== 'digest') {
    throw new Error('delivery must be immediate or digest');
  }
  return value;
}

function parseScope(value: unknown): 'all' | readonly string[] {
  if (value === undefined || value === 'all') return 'all';
  if (!Array.isArray(value)) {
    throw new Error('scope must be all or an array');
  }
  const domains = uniqueNonempty(value);
  if (domains.length !== value.length) {
    throw new Error('scope must contain unique nonempty domains');
  }
  return domains;
}

function parseParameters(
  value: unknown,
): Readonly<Record<string, string | number | boolean>> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error('parameters must be an object');
  const entries: [string, string | number | boolean][] = [];
  for (const [key, parameter] of Object.entries(value)) {
    if (
      key.length === 0 ||
      (typeof parameter !== 'string' &&
        typeof parameter !== 'number' &&
        typeof parameter !== 'boolean') ||
      (typeof parameter === 'number' && !Number.isFinite(parameter))
    ) {
      throw new Error('parameters must contain finite scalar values');
    }
    entries.push([key, parameter]);
  }
  return Object.fromEntries(entries);
}

function finiteNonnegative(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a finite nonnegative number`);
  }
  return value;
}

function nonnegativeInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a nonnegative integer`);
  }
  return value;
}

function nullableNonnegativeInteger(
  value: unknown,
  name: string,
): number | null {
  if (value === undefined || value === null) return null;
  return nonnegativeInteger(value, name);
}

function uniqueNonempty(values: readonly unknown[]): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) {
      continue;
    }
    seen.add(value);
    output.push(value);
  }
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
