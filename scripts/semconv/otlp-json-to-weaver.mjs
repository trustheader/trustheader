import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const SPAN_KIND_MAP = {
  1: "internal",
  2: "server",
  3: "client",
  4: "producer",
  5: "consumer",
  SPAN_KIND_INTERNAL: "internal",
  SPAN_KIND_SERVER: "server",
  SPAN_KIND_CLIENT: "client",
  SPAN_KIND_PRODUCER: "producer",
  SPAN_KIND_CONSUMER: "consumer",
};

const STATUS_CODE_MAP = {
  0: "unset",
  1: "ok",
  2: "error",
  STATUS_CODE_UNSET: "unset",
  STATUS_CODE_OK: "ok",
  STATUS_CODE_ERROR: "error",
};

/**
 * Read the digest-pinned `otel/weaver` image reference from `semconv.just` so
 * Renovate manages one pin across generation, drift checks, and live-check.
 */
export function pinnedWeaverImage(repoRoot) {
  const source = readFileSync(path.join(repoRoot, "semconv.just"), "utf8");
  const match = /^weaver_version\s*:=\s*"([^"]+)"/mu.exec(source);
  if (!match) {
    throw new Error("semconv.just does not define weaver_version");
  }
  return `otel/weaver:${match[1]}`;
}

function decodeAnyValue(value) {
  if (value === null || value === undefined || typeof value !== "object") return undefined;
  if ("stringValue" in value) return value.stringValue;
  if ("boolValue" in value) return Boolean(value.boolValue);
  if ("intValue" in value) {
    const parsed = Number(value.intValue);
    return Number.isSafeInteger(parsed) ? parsed : Number.parseInt(String(value.intValue), 10);
  }
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("arrayValue" in value && Array.isArray(value.arrayValue?.values)) {
    return value.arrayValue.values.map(decodeAnyValue);
  }
  return undefined;
}

function decodeAttributes(attributes) {
  if (!Array.isArray(attributes)) return [];
  return attributes
    .filter((entry) => entry && typeof entry.key === "string")
    .map((entry) => ({
      name: entry.key,
      value: decodeAnyValue(entry.value),
    }));
}

function decodeResource(resource) {
  const attributes = decodeAttributes(resource?.attributes);
  if (attributes.length === 0) return [];
  return [{ resource: { attributes } }];
}

function decodeSpan(span) {
  const statusCode = STATUS_CODE_MAP[span.status?.code];
  const status =
    statusCode === undefined
      ? null
      : {
          code: statusCode,
          message: typeof span.status?.message === "string" ? span.status.message : "",
        };
  return {
    span: {
      name: String(span.name ?? ""),
      kind: SPAN_KIND_MAP[span.kind] ?? "internal",
      status,
      attributes: decodeAttributes(span.attributes),
    },
  };
}

function decodeNumberDataPoints(points) {
  if (!Array.isArray(points)) return [];
  return points.map((point) => ({
    value:
      "asInt" in point
        ? Number.parseInt(String(point.asInt), 10)
        : "asDouble" in point
          ? Number(point.asDouble)
          : 0,
    attributes: decodeAttributes(point.attributes),
  }));
}

function decodeMetric(metric) {
  let instrument = "gauge";
  let dataPoints = [];
  if (metric.sum) {
    instrument = metric.sum.isMonotonic ? "counter" : "up_down_counter";
    dataPoints = decodeNumberDataPoints(metric.sum.dataPoints);
  } else if (metric.gauge) {
    instrument = "gauge";
    dataPoints = decodeNumberDataPoints(metric.gauge.dataPoints);
  } else if (metric.histogram) {
    instrument = "histogram";
    dataPoints = (metric.histogram.dataPoints ?? []).map((point) => ({
      count: Number.parseInt(String(point.count ?? 0), 10),
      sum: typeof point.sum === "number" ? point.sum : undefined,
      attributes: decodeAttributes(point.attributes),
    }));
  }
  return {
    metric: {
      name: String(metric.name ?? ""),
      instrument,
      unit: String(metric.unit ?? ""),
      data_points: dataPoints,
    },
  };
}

function decodeLogRecord(record) {
  return {
    log: {
      event_name: typeof record.eventName === "string" ? record.eventName : "",
      severity_number: typeof record.severityNumber === "number" ? record.severityNumber : null,
      severity_text: typeof record.severityText === "string" ? record.severityText : null,
      body: decodeAnyValue(record.body) ?? null,
      attributes: decodeAttributes(record.attributes),
    },
  };
}

/**
 * Translate OTLP/HTTP JSON payloads (`resourceLogs`, `resourceSpans`,
 * `resourceMetrics`) into Weaver `registry live-check --input-format json`
 * sample objects without filtering or normalizing unknown attributes.
 */
export function otlpJsonToWeaverSamples(payloads) {
  const samples = [];
  for (const payload of payloads) {
    if (!payload || typeof payload !== "object") continue;

    for (const resourceSpans of payload.resourceSpans ?? []) {
      samples.push(...decodeResource(resourceSpans.resource));
      for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
        for (const span of scopeSpans.spans ?? []) {
          samples.push(decodeSpan(span));
        }
      }
    }

    for (const resourceMetrics of payload.resourceMetrics ?? []) {
      samples.push(...decodeResource(resourceMetrics.resource));
      for (const scopeMetrics of resourceMetrics.scopeMetrics ?? []) {
        for (const metric of scopeMetrics.metrics ?? []) {
          samples.push(decodeMetric(metric));
        }
      }
    }

    for (const resourceLogs of payload.resourceLogs ?? []) {
      samples.push(...decodeResource(resourceLogs.resource));
      for (const scopeLogs of resourceLogs.scopeLogs ?? []) {
        for (const record of scopeLogs.logRecords ?? []) {
          samples.push(decodeLogRecord(record));
        }
      }
    }
  }
  return samples;
}

/**
 * Translate an ingest WorkerTracing span captured in tests into a Weaver sample.
 */
export function ingestSpanToWeaverSample(span) {
  return {
    span: {
      name: span.name,
      kind: "internal",
      status: null,
      attributes: Object.entries(span.attributes).map(([name, value]) => ({ name, value })),
    },
  };
}

/**
 * Translate a structured ingest counter record (`src/observability/telemetry.ts`)
 * into a Weaver metric sample.
 */
export function ingestMetricToWeaverSample(record) {
  const attributes = [
    { name: "dmarc.worker", value: record.worker },
    { name: "ingest.stage", value: record.stage },
    { name: "ingest.outcome", value: record.outcome },
    { name: "ingest.report_type", value: record.report_type },
    ...(record.reporter_key === undefined
      ? []
      : [{ name: "ingest.reporter_key", value: record.reporter_key }]),
    ...(record.domain_key === undefined
      ? []
      : [{ name: "ingest.domain_key", value: record.domain_key }]),
  ];
  return {
    metric: {
      name: record.metric_name,
      instrument: record.metric_type,
      unit: record.unit,
      data_points: [{ value: record.value, attributes }],
    },
  };
}

/**
 * Pipe Weaver JSON samples into the digest-pinned `otel/weaver` container's
 * `registry live-check` subcommand and return the parsed JSON report and exit status.
 *
 * Uses `docker create` + `docker cp` + `docker start -a -i` instead of `-v` bind mounts
 * so live-check works inside Docker-out-of-Docker CI runners where host paths differ from
 * the runner container's workspace.
 */
export function runWeaverLiveCheck(samples, { repoRoot, image = pinnedWeaverImage(repoRoot) }) {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  const telemetryDir = path.join(repoRoot, "telemetry");
  const create = spawnSync(
    "docker",
    [
      "create",
      "-i",
      "-u",
      `${uid}:${gid}`,
      "-e",
      "HOME=/tmp",
      "-w",
      "/tmp/telemetry",
      image,
      "registry",
      "live-check",
      "-r",
      "registry",
      "--input-source",
      "stdin",
      "--input-format",
      "json",
      "--format",
      "json",
      "--no-stream",
      "--fail-on",
      "violation",
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (create.error) {
    throw create.error;
  }
  if (create.status !== 0) {
    throw new Error(`docker create failed (${create.status}): ${create.stderr.trim()}`);
  }
  const cid = create.stdout.trim();
  try {
    const copy = spawnSync("docker", ["cp", `${telemetryDir}/.`, `${cid}:/tmp/telemetry`], {
      encoding: "utf8",
      timeout: 30_000,
    });
    if (copy.error) {
      throw copy.error;
    }
    if (copy.status !== 0) {
      throw new Error(`docker cp failed (${copy.status}): ${copy.stderr.trim()}`);
    }
    const result = spawnSync("docker", ["start", "-a", "-i", cid], {
      input: JSON.stringify(samples),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60_000,
    });
    if (result.error) {
      throw result.error;
    }
    const stdout = result.stdout.trim();
    const report = stdout.length > 0 ? JSON.parse(stdout) : null;
    return {
      exitCode: result.status ?? 1,
      report,
      stderr: result.stderr,
    };
  } finally {
    spawnSync("docker", ["rm", "-f", cid], { encoding: "utf8", timeout: 15_000 });
  }
}
