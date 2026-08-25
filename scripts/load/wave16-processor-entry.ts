import processor, { TenantCoordinator } from "../../src/workers/processor";

export { TenantCoordinator };

const isolatedAnalytics: AnalyticsEngineDataset = {
  writeDataPoint(): void {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "info",
        event: "wave16.analytics-write-skipped",
        worker: "processor",
      }),
    );
  },
};

export interface Wave16InvocationMeasurement {
  d1BindingCalls: number;
  d1MetaResults: number;
  d1MetaUnavailableCalls: number;
  d1RowsRead: number;
  d1RowsWritten: number;
  d1DurationMs: number;
  d1Changes: number;
  d1TotalAttempts: number;
  r2BindingCalls: number;
  kvBindingCalls: number;
  queueBindingCalls: number;
}

export function createInvocationMeasurement(): Wave16InvocationMeasurement {
  return {
    d1BindingCalls: 0,
    d1MetaResults: 0,
    d1MetaUnavailableCalls: 0,
    d1RowsRead: 0,
    d1RowsWritten: 0,
    d1DurationMs: 0,
    d1Changes: 0,
    d1TotalAttempts: 0,
    r2BindingCalls: 0,
    kvBindingCalls: 0,
    queueBindingCalls: 0,
  };
}

export function createMeasuredProcessorEnvironment(
  env: Cloudflare.ProcessorEnv,
  measurement: Wave16InvocationMeasurement,
): Cloudflare.ProcessorEnv {
  return {
    ...env,
    DB: measuredD1(env.DB, measurement),
    ARCHIVE: measuredBinding(env.ARCHIVE, R2_OPERATIONS, () => {
      measurement.r2BindingCalls += 1;
    }),
    REFERENCE_DATA: measuredBinding(env.REFERENCE_DATA, R2_OPERATIONS, () => {
      measurement.r2BindingCalls += 1;
    }),
    CACHE: measuredBinding(env.CACHE, KV_OPERATIONS, () => {
      measurement.kvBindingCalls += 1;
    }),
    INGEST_QUEUE: measuredBinding(env.INGEST_QUEUE, QUEUE_OPERATIONS, () => {
      measurement.queueBindingCalls += 1;
    }),
    INGEST_DLQ: measuredBinding(env.INGEST_DLQ, QUEUE_OPERATIONS, () => {
      measurement.queueBindingCalls += 1;
    }),
  };
}

export function invocationMeasurementLog(
  batch: MessageBatch,
  measurement: Wave16InvocationMeasurement,
  timestamp = new Date(),
): Record<string, unknown> {
  return {
    timestamp: timestamp.toISOString(),
    level: "info",
    event: "wave16.measurement",
    worker: "processor",
    queue: batch.queue,
    batchSize: batch.messages.length,
    deliveryAttempts: batch.messages.map((message) => message.attempts),
    ...measurement,
    measuredBindingSubrequests:
      measurement.d1BindingCalls +
      measurement.r2BindingCalls +
      measurement.kvBindingCalls +
      measurement.queueBindingCalls,
  };
}

const D1_EXECUTION_METHODS = new Set(["all", "first", "raw", "run"]);
const R2_OPERATIONS = new Set([
  "createMultipartUpload",
  "delete",
  "get",
  "head",
  "list",
  "put",
  "resumeMultipartUpload",
]);
const KV_OPERATIONS = new Set(["delete", "get", "getWithMetadata", "list", "put"]);
const QUEUE_OPERATIONS = new Set(["send", "sendBatch"]);

function measuredD1(database: D1Database, measurement: Wave16InvocationMeasurement): D1Database {
  const rawStatements = new WeakMap<object, D1PreparedStatement>();
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === "bind" && typeof value === "function") {
          return (...parameters: unknown[]) =>
            wrapStatement(value.apply(target, parameters) as D1PreparedStatement);
        }
        if (typeof property === "string" && D1_EXECUTION_METHODS.has(property)) {
          return async (...parameters: unknown[]) => {
            measurement.d1BindingCalls += 1;
            const result = await (value as (...args: unknown[]) => unknown).apply(
              target,
              parameters,
            );
            if (aggregateD1Meta(result, measurement) === 0) measurement.d1MetaUnavailableCalls += 1;
            return result;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    rawStatements.set(proxy, statement);
    return proxy;
  };

  return new Proxy(database, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "prepare" && typeof value === "function") {
        return (...parameters: unknown[]) =>
          wrapStatement(value.apply(target, parameters) as D1PreparedStatement);
      }
      if (property === "batch" && typeof value === "function") {
        return async (statements: D1PreparedStatement[]) => {
          measurement.d1BindingCalls += 1;
          const result = await value.call(
            target,
            statements.map((statement) => rawStatements.get(statement) ?? statement),
          );
          const aggregated = aggregateD1Meta(result, measurement);
          measurement.d1MetaUnavailableCalls += Math.max(0, result.length - aggregated);
          return result;
        };
      }
      if (property === "exec" && typeof value === "function") {
        return async (...parameters: unknown[]) => {
          measurement.d1BindingCalls += 1;
          measurement.d1MetaUnavailableCalls += 1;
          return value.apply(target, parameters);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function measuredBinding<T extends object>(
  binding: T,
  operations: ReadonlySet<string>,
  count: () => void,
): T {
  return new Proxy(binding, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (typeof property === "string" && operations.has(property)) {
        return (...parameters: unknown[]) => {
          count();
          return value.apply(target, parameters);
        };
      }
      return value.bind(target);
    },
  });
}

function aggregateD1Meta(value: unknown, measurement: Wave16InvocationMeasurement): number {
  const results = Array.isArray(value) ? value : [value];
  let aggregated = 0;
  for (const result of results) {
    if (!isRecord(result) || !isRecord(result.meta)) continue;
    aggregated += 1;
    const meta = result.meta;
    measurement.d1MetaResults += 1;
    measurement.d1RowsRead += finiteNumber(meta.rows_read);
    measurement.d1RowsWritten += finiteNumber(meta.rows_written);
    measurement.d1DurationMs += finiteNumber(meta.duration);
    measurement.d1Changes += finiteNumber(meta.changes);
    measurement.d1TotalAttempts += finiteNumber(meta.total_attempts);
  }
  return aggregated;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export default {
  async queue(
    batch: MessageBatch,
    env: Cloudflare.ProcessorEnv,
    context: ExecutionContext,
  ): Promise<void> {
    const measurement = createInvocationMeasurement();
    const measuredEnvironment = createMeasuredProcessorEnvironment(
      { ...env, ANALYTICS: isolatedAnalytics },
      measurement,
    );
    try {
      await processor.queue?.(batch, measuredEnvironment, context);
    } finally {
      console.log(JSON.stringify(invocationMeasurementLog(batch, measurement)));
    }
  },
} satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
