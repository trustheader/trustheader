import type { AlertSeverity } from "../shared/types";
import type {
  AlertDispatchRequest,
  AlertDispatchResult,
  AlertEventDispatcher,
  AlertRuleConfigV1,
} from "./engine";
import type { AlertRuleRecord } from "./repository";

const INGEST_PIPELINE_QUIET_RULE_TYPE = "ingest-pipeline-quiet";
const INGEST_PIPELINE_QUIET_EVENT_TYPE = "ingest-pipeline-quiet";
const NO_REPORT_RULE_TYPE = "no-report";
const NO_REPORT_EVENT_TYPE = "no-report";

export interface AlertEvaluationStore {
  listRules(tenantId: string): Promise<readonly AlertRuleRecord[]>;
  lastEvaluatedAt(
    tenantId: string,
    ruleId: number,
    policyDomain: string | null,
  ): Promise<string | null>;
  markEvaluated(
    tenantId: string,
    ruleId: number,
    policyDomain: string | null,
    evaluatedAt: string,
  ): Promise<void>;
}

export interface AlertEvaluationSignal {
  readonly value: number;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly eventKey?: string | null;
}

export interface AlertRuleEvaluationContext {
  readonly tenantId: string;
  readonly policyDomain: string | null;
  readonly rule: AlertRuleRecord;
  readonly config: AlertRuleConfigV1;
  readonly now: Date;
}

export interface AlertRuleEvaluation extends AlertEvaluationSignal {
  /** An independent event from the same observation and rule evaluation. */
  readonly additionalSignal?: AlertEvaluationSignal;
  /** Additional independent events from one bounded multi-item rule evaluation. */
  readonly additionalSignals?: readonly AlertEvaluationSignal[];
}

export interface AlertRuleEvaluatorV1 {
  readonly ruleType: string;
  readonly scopeKind?: "domain" | "tenant";
  evaluate(context: AlertRuleEvaluationContext): Promise<AlertRuleEvaluation | null>;
}

export interface AlertEvaluationError {
  readonly ruleId: number;
  readonly policyDomain: string | null;
  readonly stage: "schedule" | "evaluate" | "storage" | "dispatch";
  readonly message: string;
}

export interface AlertEvaluationContinuation {
  /** Time the evaluator read the evidence, unchanged across dispatch chunks. */
  readonly observedAt: number;
  readonly ruleId: number;
  readonly ruleType: string;
  readonly policyDomain: string | null;
  readonly signals: readonly AlertEvaluationSignal[];
}

export interface AlertEvaluationRunResult {
  readonly continuation: AlertEvaluationContinuation | null;
  readonly evaluated: number;
  readonly skipped: number;
  readonly suppressed: number;
  readonly dispatched: number;
  readonly errors: readonly AlertEvaluationError[];
  readonly deadlineReached: boolean;
}

type Dispatcher = Pick<AlertEventDispatcher, "dispatch">;

export class AlertEvaluationEngine {
  readonly #store: AlertEvaluationStore;
  readonly #dispatcher: Dispatcher;
  readonly #evaluators: ReadonlyMap<string, AlertRuleEvaluatorV1>;
  readonly #now: () => Date;

  constructor(options: {
    readonly store: AlertEvaluationStore;
    readonly dispatcher: Dispatcher;
    readonly evaluators: readonly AlertRuleEvaluatorV1[];
    readonly now?: () => Date;
  }) {
    this.#store = options.store;
    this.#dispatcher = options.dispatcher;
    this.#now = options.now ?? (() => new Date());
    const evaluators = new Map<string, AlertRuleEvaluatorV1>();
    for (const evaluator of options.evaluators) {
      if (evaluators.has(evaluator.ruleType)) {
        throw new Error(`duplicate evaluator for ${evaluator.ruleType}`);
      }
      evaluators.set(evaluator.ruleType, evaluator);
    }
    this.#evaluators = evaluators;
  }

  async evaluate(request: {
    readonly tenantId: string;
    readonly policyDomains: readonly (string | null)[];
    readonly deadlineAt: number;
    readonly triggeredAt?: Readonly<Record<string, number>>;
    readonly continuation?: AlertEvaluationContinuation | null;
    readonly interruptedStartedAt?: number;
    readonly onBeforeDispatch?: (continuation: AlertEvaluationContinuation) => void;
    readonly onProgress?: (continuation: AlertEvaluationContinuation | null) => Promise<void>;
  }): Promise<AlertEvaluationRunResult> {
    const tenantId = request.tenantId.trim();
    if (tenantId === "" || !Number.isFinite(request.deadlineAt)) {
      throw new Error("alert evaluation request is invalid");
    }
    const requestedScopes = uniqueNonempty(request.policyDomains);
    const domains = requestedScopes.filter((policyDomain) => policyDomain !== null);
    const scopes = requestedScopes.includes(null) ? [null, ...domains] : requestedScopes;
    const rules = (await this.#store.listRules(tenantId)).filter((rule) => rule.enabled);
    const errors: AlertEvaluationError[] = [];
    let evaluated = 0;
    let skipped = 0;
    let suppressed = 0;
    let dispatched = 0;
    let deadlineReached = false;
    // Resume the interrupted rule first. Discard a batch if its rule or scope was removed.
    const pending = request.continuation;
    const resumeRule =
      pending && scopes.includes(pending.policyDomain)
        ? rules.find(
            (rule) =>
              rule.ruleId === pending.ruleId &&
              rule.ruleType === pending.ruleType &&
              inScope(rule.config.scope, pending.policyDomain),
          )
        : undefined;
    let continuation = resumeRule && pending ? pending : null;
    // Drain saved signals first. The normal sweep then checks fresh triggers even
    // for rules and domains that preceded the saved batch.
    const work = scopes.map((policyDomain) => ({ policyDomain, rules }));
    if (continuation && resumeRule) {
      work.unshift({ policyDomain: continuation.policyDomain, rules: [resumeRule] });
    }
    let tenantPipelineQuiet = false;
    const pipelineQuietPreflight = new Map<
      number,
      { readonly signals: readonly AlertEvaluationSignal[] } | { readonly failed: true }
    >();

    if (requestedScopes.includes(null)) {
      for (const rule of rules) {
        if (rule.ruleType !== INGEST_PIPELINE_QUIET_RULE_TYPE) continue;
        const evaluator = this.#evaluators.get(rule.ruleType);
        if (evaluator === undefined || (evaluator.scopeKind ?? "domain") !== "tenant") continue;
        const at = this.#now();
        if (at.getTime() >= request.deadlineAt) {
          deadlineReached = true;
          break;
        }
        try {
          const signals = validatedSignals(
            await evaluator.evaluate({
              tenantId,
              policyDomain: null,
              rule,
              config: rule.config,
              now: at,
            }),
          );
          pipelineQuietPreflight.set(rule.ruleId, { signals });
          if (
            signals.some(
              (signal) =>
                signal.value >= rule.config.threshold &&
                isTenantPipelineQuietSignal(null, rule.ruleType, signal.eventType),
            )
          ) {
            tenantPipelineQuiet = true;
          }
        } catch (error: unknown) {
          pipelineQuietPreflight.set(rule.ruleId, { failed: true });
          errors.push(evaluationError(rule, null, "evaluate", error));
        }
      }
    }

    evaluation: for (const { policyDomain, rules: scopeRules } of work) {
      for (const rule of scopeRules) {
        const at = this.#now();
        if (at.getTime() >= request.deadlineAt) {
          deadlineReached = true;
          break evaluation;
        }
        const remaining = continuation?.signals;
        // Older saved batches have no timestamp. Leave them due for a fresh read.
        const observedAt = continuation ? (continuation.observedAt ?? 0) : at.getTime();
        continuation = null;
        if (!inScope(rule.config.scope, policyDomain)) {
          skipped += 1;
          continue;
        }
        const evaluator = this.#evaluators.get(rule.ruleType);
        if (evaluator === undefined) {
          skipped += 1;
          continue;
        }
        if ((evaluator.scopeKind ?? "domain") !== scopeKind(policyDomain)) {
          skipped += 1;
          continue;
        }

        let previous: string | null = null;
        if (!remaining) {
          try {
            previous = await this.#store.lastEvaluatedAt(tenantId, rule.ruleId, policyDomain);
          } catch (error: unknown) {
            errors.push(evaluationError(rule, policyDomain, "schedule", error));
            continue;
          }
        }
        const trigger = request.triggeredAt?.[rule.ruleType];
        const fresh = trigger !== undefined && previous !== null && trigger > Date.parse(previous);
        const alreadyEvaluatedInRun =
          request.interruptedStartedAt !== undefined &&
          previous !== null &&
          Date.parse(previous) >= request.interruptedStartedAt;
        if (
          !fresh &&
          (alreadyEvaluatedInRun || !isDue(previous, at, rule.config.evaluationIntervalSeconds))
        ) {
          skipped += 1;
          continue;
        }
        if (isSuppressed(policyDomain, at, rule.config)) {
          suppressed += 1;
          await markEvaluated(this.#store, tenantId, rule, policyDomain, at, errors);
          continue;
        }

        evaluated += 1;
        let signals: readonly AlertEvaluationSignal[];
        const preflight =
          policyDomain === null ? pipelineQuietPreflight.get(rule.ruleId) : undefined;
        if (preflight !== undefined && "failed" in preflight) {
          await markEvaluated(this.#store, tenantId, rule, policyDomain, at, errors);
          continue;
        }
        try {
          signals =
            remaining ??
            preflight?.signals ??
            validatedSignals(
              await evaluator.evaluate({
                tenantId,
                policyDomain,
                rule,
                config: rule.config,
                now: at,
              }),
            );
        } catch (error: unknown) {
          errors.push(evaluationError(rule, policyDomain, "evaluate", error));
          await markEvaluated(this.#store, tenantId, rule, policyDomain, at, errors);
          continue;
        }
        for (const [index, signal] of signals.entries()) {
          if (signal.value < rule.config.threshold) continue;

          if (isTenantPipelineQuietSignal(policyDomain, rule.ruleType, signal.eventType)) {
            tenantPipelineQuiet = true;
          }
          if (
            tenantPipelineQuiet &&
            policyDomain !== null &&
            rule.ruleType === NO_REPORT_RULE_TYPE &&
            signal.eventType === NO_REPORT_EVENT_TYPE
          ) {
            suppressed += 1;
            continue;
          }

          if (this.#now().getTime() >= request.deadlineAt) {
            deadlineReached = true;
            continuation = {
              observedAt,
              ruleId: rule.ruleId,
              ruleType: rule.ruleType,
              policyDomain,
              signals: signals.slice(index),
            };
            break evaluation;
          }
          const dispatch: AlertDispatchRequest = {
            tenantId,
            ruleId: rule.ruleId,
            ruleType: rule.ruleType,
            eventKey:
              signal.eventKey === undefined
                ? `${String(rule.ruleId)}:${policyDomain ?? "tenant"}:${signal.eventType}`
                : signal.eventKey,
            policyDomain,
            eventType: signal.eventType,
            severity: signal.severity,
            detail: signal.detail,
            delivery: rule.config.delivery,
            channelIds: rule.config.channelIds,
            dedupeWindowSeconds: rule.config.dedupeWindowSeconds,
          };
          const nextContinuation: AlertEvaluationContinuation = {
            observedAt,
            ruleId: rule.ruleId,
            ruleType: rule.ruleType,
            policyDomain,
            signals: signals.slice(index + 1),
          };
          request.onBeforeDispatch?.(nextContinuation);
          try {
            const result: AlertDispatchResult = await this.#dispatcher.dispatch(dispatch);
            if (result.state !== "suppressed") dispatched += 1;
            await request.onProgress?.(nextContinuation);
          } catch (error: unknown) {
            errors.push(evaluationError(rule, policyDomain, "dispatch", error));
          }
        }
        if (signals.length > 0 || remaining !== undefined) {
          await request.onProgress?.({
            observedAt,
            ruleId: rule.ruleId,
            ruleType: rule.ruleType,
            policyDomain,
            signals: [],
          });
        }
        await markEvaluated(
          this.#store,
          tenantId,
          rule,
          policyDomain,
          new Date(observedAt),
          errors,
        );
        if (signals.length > 0 || remaining !== undefined) {
          await request.onProgress?.(null);
        }
      }
    }

    return {
      continuation,
      evaluated,
      skipped,
      suppressed,
      dispatched,
      errors,
      deadlineReached,
    };
  }
}

function validatedSignals(
  evaluation: AlertRuleEvaluation | null,
): readonly AlertEvaluationSignal[] {
  if (evaluation === null) return [];
  const signals: AlertEvaluationSignal[] = [evaluation];
  if (evaluation.additionalSignal !== undefined) {
    signals.push(evaluation.additionalSignal);
  }
  if (evaluation.additionalSignals !== undefined) {
    signals.push(...evaluation.additionalSignals);
  }
  for (const signal of signals) {
    if (
      !Number.isFinite(signal.value) ||
      signal.value < 0 ||
      signal.eventType.trim() === "" ||
      signal.eventKey?.trim() === ""
    ) {
      throw new Error("evaluator returned an invalid signal");
    }
  }
  return signals;
}

function isTenantPipelineQuietSignal(
  policyDomain: string | null,
  ruleType: string,
  eventType: string,
): boolean {
  return (
    policyDomain === null &&
    ruleType === INGEST_PIPELINE_QUIET_RULE_TYPE &&
    eventType === INGEST_PIPELINE_QUIET_EVENT_TYPE
  );
}

function inScope(scope: AlertRuleConfigV1["scope"], policyDomain: string | null): boolean {
  return policyDomain === null || scope === "all" || scope.includes(policyDomain);
}

function isDue(previous: string | null, now: Date, intervalSeconds: number): boolean {
  if (previous === null) return true;
  const timestamp = Date.parse(previous);
  return !Number.isFinite(timestamp) || now.getTime() - timestamp >= intervalSeconds * 1_000;
}

function isSuppressed(policyDomain: string | null, now: Date, config: AlertRuleConfigV1): boolean {
  const timestamp = now.getTime();
  return config.suppressions.some((suppression) => {
    const inDomain =
      suppression.domains === undefined ||
      (policyDomain !== null && suppression.domains.includes(policyDomain));
    return (
      inDomain &&
      timestamp >= Date.parse(suppression.startsAt) &&
      timestamp < Date.parse(suppression.endsAt)
    );
  });
}

async function markEvaluated(
  store: AlertEvaluationStore,
  tenantId: string,
  rule: AlertRuleRecord,
  policyDomain: string | null,
  at: Date,
  errors: AlertEvaluationError[],
): Promise<void> {
  try {
    await store.markEvaluated(tenantId, rule.ruleId, policyDomain, at.toISOString());
  } catch (error: unknown) {
    errors.push(evaluationError(rule, policyDomain, "storage", error));
  }
}

function evaluationError(
  rule: AlertRuleRecord,
  policyDomain: string | null,
  stage: AlertEvaluationError["stage"],
  error: unknown,
): AlertEvaluationError {
  return {
    ruleId: rule.ruleId,
    policyDomain,
    stage,
    message: error instanceof Error ? error.message : "Alert evaluation failed.",
  };
}

function uniqueNonempty(values: readonly (string | null)[]): readonly (string | null)[] {
  const unique = new Set<string | null>();
  for (const value of values) {
    if (value !== null && value.trim() === "") {
      throw new Error("policy domain is empty");
    }
    unique.add(value);
  }
  return [...unique];
}

function scopeKind(policyDomain: string | null): "domain" | "tenant" {
  return policyDomain === null ? "tenant" : "domain";
}
