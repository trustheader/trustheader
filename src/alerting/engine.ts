import type {
  AlertEventRow,
  AlertRuleRow,
  AlertSeverity,
} from '../shared/types';

export type AlertDeliveryMode = 'immediate' | 'digest';

export interface AlertRuleConfigV1 {
  readonly configVersion: 1;
  readonly delivery: AlertDeliveryMode;
  readonly scope: 'all' | readonly string[];
  readonly channelIds: readonly string[];
  readonly threshold: number;
  readonly evaluationIntervalSeconds: number;
  readonly dedupeWindowSeconds: number;
  readonly suppressions: readonly AlertSuppression[];
  readonly parameters: Readonly<Record<string, string | number | boolean>>;
}

export interface AlertRuleConfig {
  readonly threshold: number;
  readonly channels: readonly string[];
  readonly evaluationIntervalSeconds: number;
  readonly dedupeWindowSeconds: number;
  readonly suppressions: readonly AlertSuppression[];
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
    suppressions: value.suppressions.map(parseSuppression),
    parameters,
  };
}

export interface AlertSuppression {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly domains?: readonly string[];
}

export interface AlertMeasurement {
  readonly value: number;
  readonly severity: AlertEventRow['severity'];
  readonly detail: string | null;
  readonly eventType?: string;
}

export interface AlertEvaluationContext {
  readonly tenantId: string;
  readonly domain: string;
  readonly rule: AlertRuleRow;
  readonly config: AlertRuleConfig;
  readonly now: Date;
}

export interface AlertEvaluator {
  readonly ruleType: string;
  evaluate(context: AlertEvaluationContext): Promise<AlertMeasurement | null>;
}

export interface AlertClock {
  now(): Date;
}

export interface AlertDelivery {
  deliver(channel: string, event: AlertEventRow): Promise<void>;
}

export interface RecentAlertQuery {
  readonly tenantId: string;
  readonly ruleId: number;
  readonly domain: string;
  readonly eventType: string;
  readonly since: string;
}

export type NewAlertEvent = Omit<AlertEventRow, 'id' | 'delivered_at'>;

export interface AlertHistoryQuery {
  readonly tenantId: string;
  readonly domain?: string;
  readonly limit: number;
}

export interface AlertStorage {
  listRules(tenantId: string): Promise<readonly AlertRuleRow[]>;
  saveRule(rule: AlertRuleRow): Promise<AlertRuleRow>;
  lastEvaluatedAt(
    tenantId: string,
    ruleId: number,
    domain: string,
  ): Promise<string | null>;
  markEvaluated(
    tenantId: string,
    ruleId: number,
    domain: string,
    evaluatedAt: string,
  ): Promise<void>;
  createEventIfNotRecent(
    event: NewAlertEvent,
    recent: RecentAlertQuery,
  ): Promise<AlertEventRow | null>;
  markDelivered(
    tenantId: string,
    eventId: number,
    deliveredAt: string,
  ): Promise<void>;
  listEvents(query: AlertHistoryQuery): Promise<readonly AlertEventRow[]>;
}

export interface AlertEngineError {
  readonly ruleId: number;
  readonly domain: string;
  readonly stage: 'config' | 'schedule' | 'evaluate' | 'storage' | 'delivery';
  readonly message: string;
}

export interface AlertEvaluationResult {
  readonly evaluated: number;
  readonly skipped: number;
  readonly suppressed: number;
  readonly deduplicated: number;
  readonly eventsCreated: number;
  readonly deliveries: number;
  readonly errors: readonly AlertEngineError[];
  readonly deadlineReached: boolean;
  readonly limitReached: boolean;
}

export class AlertRuleEngine {
  private readonly storage: AlertStorage;
  private readonly delivery: AlertDelivery;
  private readonly clock: AlertClock;
  private readonly evaluators: ReadonlyMap<string, AlertEvaluator>;
  private readonly maxEvaluationsPerRun: number;

  constructor(options: {
    readonly storage: AlertStorage;
    readonly delivery: AlertDelivery;
    readonly clock: AlertClock;
    readonly evaluators: readonly AlertEvaluator[];
    readonly maxEvaluationsPerRun?: number;
  }) {
    this.storage = options.storage;
    this.delivery = options.delivery;
    this.clock = options.clock;
    this.maxEvaluationsPerRun = positiveInteger(
      options.maxEvaluationsPerRun ?? 10_000,
      'maxEvaluationsPerRun',
    );
    const evaluators = new Map<string, AlertEvaluator>();
    for (const evaluator of options.evaluators) {
      if (evaluators.has(evaluator.ruleType)) {
        throw new Error(
          `duplicate evaluator for rule type ${evaluator.ruleType}`,
        );
      }
      evaluators.set(evaluator.ruleType, evaluator);
    }
    this.evaluators = evaluators;
  }

  async defineRule(
    rule: AlertRuleRow,
    config: AlertRuleConfig,
  ): Promise<AlertRuleRow> {
    const normalized = parseConfig(JSON.stringify(config));
    return this.storage.saveRule({
      ...rule,
      config_json: JSON.stringify(normalized),
    });
  }

  history(query: AlertHistoryQuery): Promise<readonly AlertEventRow[]> {
    return this.storage.listEvents({
      tenantId: query.tenantId,
      ...(query.domain === undefined ? {} : { domain: query.domain }),
      limit: Math.max(1, Math.min(1_000, Math.trunc(query.limit))),
    });
  }

  async evaluate(request: {
    readonly tenantId: string;
    readonly domains: readonly string[];
    readonly deadlineMs: number;
  }): Promise<AlertEvaluationResult> {
    const deadlineMs = positiveInteger(request.deadlineMs, 'deadlineMs');
    const deadlineAt = this.clock.now().getTime() + deadlineMs;
    const rules = (await this.storage.listRules(request.tenantId)).filter(
      (rule) => rule.is_enabled === 1,
    );
    const domains = uniqueNonempty(request.domains);
    let evaluated = 0;
    let skipped = 0;
    let suppressed = 0;
    let deduplicated = 0;
    let eventsCreated = 0;
    let deliveries = 0;
    let deadlineReached = false;
    let limitReached = false;
    const errors: AlertEngineError[] = [];

    evaluation: for (const domain of domains) {
      for (const rule of rules) {
        if (this.clock.now().getTime() >= deadlineAt) {
          deadlineReached = true;
          break evaluation;
        }
        if (evaluated >= this.maxEvaluationsPerRun) {
          limitReached = true;
          break evaluation;
        }

        let config: AlertRuleConfig;
        let evaluator: AlertEvaluator;
        try {
          config = parseConfig(rule.config_json);
          const registered = this.evaluators.get(rule.rule_type);
          if (registered === undefined) {
            throw new Error(`no evaluator for rule type ${rule.rule_type}`);
          }
          evaluator = registered;
        } catch (error: unknown) {
          errors.push(engineError(rule.id, domain, 'config', error));
          continue;
        }

        const evaluationTime = this.clock.now();
        let lastEvaluatedAt: string | null;
        try {
          lastEvaluatedAt = await this.storage.lastEvaluatedAt(
            request.tenantId,
            rule.id,
            domain,
          );
        } catch (error: unknown) {
          errors.push(engineError(rule.id, domain, 'schedule', error));
          continue;
        }
        if (!isDue(lastEvaluatedAt, evaluationTime, config)) {
          skipped += 1;
          continue;
        }
        if (isSuppressed(domain, evaluationTime, config.suppressions)) {
          suppressed += 1;
          await markEvaluated(
            this.storage,
            request.tenantId,
            rule.id,
            domain,
            evaluationTime,
            errors,
          );
          continue;
        }

        evaluated += 1;
        let measurement: AlertMeasurement | null;
        try {
          measurement = await evaluator.evaluate({
            tenantId: request.tenantId,
            domain,
            rule,
            config,
            now: evaluationTime,
          });
          if (
            measurement !== null &&
            (!Number.isFinite(measurement.value) || measurement.value < 0)
          ) {
            throw new Error('evaluator returned an invalid value');
          }
        } catch (error: unknown) {
          errors.push(engineError(rule.id, domain, 'evaluate', error));
          await markEvaluated(
            this.storage,
            request.tenantId,
            rule.id,
            domain,
            evaluationTime,
            errors,
          );
          continue;
        }

        await markEvaluated(
          this.storage,
          request.tenantId,
          rule.id,
          domain,
          evaluationTime,
          errors,
        );
        if (measurement === null || measurement.value < config.threshold) {
          continue;
        }

        const eventType = measurement.eventType ?? rule.rule_type;
        let event: AlertEventRow | null;
        try {
          event = await this.storage.createEventIfNotRecent(
            {
              tenant_id: request.tenantId,
              alert_rule_id: rule.id,
              domain,
              event_type: eventType,
              severity: measurement.severity,
              detail: measurement.detail,
              created_at: evaluationTime.toISOString(),
            },
            {
              tenantId: request.tenantId,
              ruleId: rule.id,
              domain,
              eventType,
              since: new Date(
                evaluationTime.getTime() - config.dedupeWindowSeconds * 1_000,
              ).toISOString(),
            },
          );
        } catch (error: unknown) {
          errors.push(engineError(rule.id, domain, 'storage', error));
          continue;
        }
        if (event === null) {
          deduplicated += 1;
          continue;
        }
        eventsCreated += 1;

        let allDelivered = true;
        for (const channel of config.channels) {
          try {
            await this.delivery.deliver(channel, event);
            deliveries += 1;
          } catch (error: unknown) {
            allDelivered = false;
            errors.push(engineError(rule.id, domain, 'delivery', error));
          }
        }
        if (allDelivered) {
          try {
            await this.storage.markDelivered(
              request.tenantId,
              event.id,
              this.clock.now().toISOString(),
            );
          } catch (error: unknown) {
            errors.push(engineError(rule.id, domain, 'storage', error));
          }
        }
      }
    }

    return {
      evaluated,
      skipped,
      suppressed,
      deduplicated,
      eventsCreated,
      deliveries,
      errors,
      deadlineReached,
      limitReached,
    };
  }
}

function parseConfig(source: string): AlertRuleConfig {
  const value: unknown = JSON.parse(source);
  if (!isRecord(value)) throw new Error('rule config must be an object');
  const threshold = finiteNonnegative(value.threshold, 'threshold');
  const evaluationIntervalSeconds = nonnegativeInteger(
    value.evaluationIntervalSeconds,
    'evaluationIntervalSeconds',
  );
  const dedupeWindowSeconds = nonnegativeInteger(
    value.dedupeWindowSeconds,
    'dedupeWindowSeconds',
  );
  if (!Array.isArray(value.channels) || value.channels.length === 0) {
    throw new Error('channels must be a nonempty array');
  }
  const channels = uniqueNonempty(value.channels);
  if (channels.length !== value.channels.length) {
    throw new Error('channels must be unique nonempty strings');
  }
  if (!Array.isArray(value.suppressions)) {
    throw new Error('suppressions must be an array');
  }
  const suppressions = value.suppressions.map(parseSuppression);
  return {
    threshold,
    channels,
    evaluationIntervalSeconds,
    dedupeWindowSeconds,
    suppressions,
  };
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

function isDue(
  lastEvaluatedAt: string | null,
  now: Date,
  config: AlertRuleConfig,
): boolean {
  if (lastEvaluatedAt === null) return true;
  const previous = Date.parse(lastEvaluatedAt);
  if (!Number.isFinite(previous)) return true;
  return now.getTime() - previous >= config.evaluationIntervalSeconds * 1_000;
}

function isSuppressed(
  domain: string,
  now: Date,
  suppressions: readonly AlertSuppression[],
): boolean {
  const timestamp = now.getTime();
  return suppressions.some((suppression) => {
    const appliesToDomain =
      suppression.domains === undefined || suppression.domains.includes(domain);
    return (
      appliesToDomain &&
      timestamp >= Date.parse(suppression.startsAt) &&
      timestamp < Date.parse(suppression.endsAt)
    );
  });
}

async function markEvaluated(
  storage: AlertStorage,
  tenantId: string,
  ruleId: number,
  domain: string,
  evaluatedAt: Date,
  errors: AlertEngineError[],
): Promise<void> {
  try {
    await storage.markEvaluated(
      tenantId,
      ruleId,
      domain,
      evaluatedAt.toISOString(),
    );
  } catch (error: unknown) {
    errors.push(engineError(ruleId, domain, 'storage', error));
  }
}

function engineError(
  ruleId: number,
  domain: string,
  stage: AlertEngineError['stage'],
  error: unknown,
): AlertEngineError {
  return {
    ruleId,
    domain,
    stage,
    message: error instanceof Error ? error.message : 'unclassified error',
  };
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

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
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
