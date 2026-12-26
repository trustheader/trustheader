/* global console */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Agent, fetch } from "undici";
import { runnerImport } from "vite";

const docker = promisify(execFile);
const dispatcher = new Agent();
const stopped = new AbortController();
const readinessMs = 30_000;
const image =
  "grafana/loki:3.5.5@sha256:31628519045e7f28692a7ae73b4a3fd293dccb425585ed5d16ceea3b5c9592e6";
const config = `auth_enabled: true
server:
  http_listen_address: 127.0.0.1
  http_listen_port: 0
  grpc_listen_address: 127.0.0.1
  grpc_listen_port: 0
  log_format: logfmt
  log_level: info
memberlist:
  bind_addr: [127.0.0.1]
  bind_port: 0
common:
  instance_addr: 127.0.0.1
  path_prefix: data
  replication_factor: 1
  storage:
    filesystem:
      chunks_directory: data/chunks
      rules_directory: data/rules
  ring:
    kvstore:
      store: inmemory
ingester:
  # Synthetic old-timestamp rows are freshly pushed and still in memory.
  query_store_max_look_back_period: 48h
  lifecycler:
    min_ready_duration: 0s
querier:
  query_ingesters_within: 0s
schema_config:
  configs:
    - from: 2024-01-01
      store: tsdb
      object_store: filesystem
      schema: v13
      index:
        prefix: index_
        period: 24h
limits_config:
  reject_old_samples: false
analytics:
  reporting_enabled: false
tracing:
  enabled: false
`;

function lokiFetch(url, options) {
  return fetch(url, {
    ...options,
    dispatcher,
    redirect: "error",
    signal: AbortSignal.any([options.signal, stopped.signal]),
  });
}

async function waitForLoki(getOrigin) {
  const deadline = Date.now() + readinessMs;
  do {
    stopped.signal.throwIfAborted();
    const origin = getOrigin();
    if (origin) {
      try {
        const response = await lokiFetch(`${origin}/ready`, { signal: AbortSignal.timeout(1_000) });
        await response.body?.cancel();
        if (response.ok) return origin;
      } catch {
        // The listener may not yet be serving requests.
      }
    }
    await delay(250, undefined, { signal: stopped.signal });
  } while (Date.now() < deadline);
  throw new Error(
    getOrigin()
      ? "Isolated Loki did not become ready within 30 seconds"
      : "Isolated Loki did not report a loopback listener within 30 seconds",
  );
}

const {
  module: { INGEST_ALERT_DEFINITIONS: rules },
} = await runnerImport(
  fileURLToPath(new URL("../../src/observability/alerts.ts", import.meta.url)),
);
const processor = "prd-trustheader-processor";
const minute = 60;
const hour = 60 * minute;
const evaluationTime = BigInt(Date.now() - 60_000) * 1_000_000n;
const stamp = (age) => String(evaluationTime - BigInt(age) * 1_000_000_000n);
const cron = "five-minute-cron-missed";
const daily = "daily-cron-incomplete";
const queue = "ingest-queue-age";
const assessment = "assessment-completion-stale";
const worker = "worker-exception-rate";

function events(rows, service_name = processor, labels = {}) {
  return {
    stream: { service_name, ...labels },
    values: rows.map(([age, event, fields]) => [stamp(age), JSON.stringify({ event, ...fields })]),
  };
}

function operations(service_name, outcomes, overrides = {}, exportMode = "direct") {
  return {
    stream: {
      service_name,
      service_namespace: "dmarc-reporties",
      deployment_environment_name: "production",
      ...overrides,
    },
    values: outcomes.map((outcome, i) => [
      stamp(11 * minute - i),
      outcome === "error" ? "worker operation failed" : "worker operation completed",
      { dmarc_outcome: outcome, telemetry_export_mode: exportMode },
    ]),
  };
}

const primary = processor;
const secondary = "dmarc-reporties-public";
const noon = { cron: "0 12 * * *" };
const queuePoll = (backlogCount, oldestAgeSeconds) => ({
  cron: "*/5 * * * *",
  backlogCount,
  oldestAgeSeconds,
});
const freshTick = "inbound-evidence-retention-completed";
const failedTick = "inbound-evidence-retention-failed";
const dailyDone = "processor-daily-completed";
const queueAge = "ingest-queue-backlog-observed";
const assessmentTiming = "assessment-chunk-timing";
const successes = (count) => Array.from({ length: count }, () => "success");
const dailyPositive = [events([[26 * hour - 1, dailyDone, noon]])];

async function assertOldFixtureVisible(origin) {
  const headers = { "X-Scope-OrgID": "visibility-control", "Content-Type": "application/json" };
  const push = await lokiFetch(`${origin}/loki/api/v1/push`, {
    method: "POST",
    headers,
    body: JSON.stringify({ streams: dailyPositive }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(push.status, 204, "old fixture positive-control push");
  const params = new URLSearchParams({
    query: `sum(count_over_time({service_name="${processor}"}[26h]))`,
    time: String(evaluationTime),
  });
  const response = await lokiFetch(`${origin}/loki/api/v1/query?${params}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, "old fixture positive-control query");
  const { data } = await response.json();
  assert.equal(data.resultType, "vector", "old fixture positive-control result type");
  assert.deepEqual(
    data.result.map(({ value }) => Number(value[1])),
    [1],
    "old fixture is visible without event filters or zero-fill",
  );
  console.log("PASS old fixture visibility control");
}

// Expectations are query values and which instances cross the provisioned threshold, not substrings.
const cases = [
  [
    cron,
    "fresh idle tick",
    [events([[10 * minute - 1, freshTick, { deleted: 0 }]])],
    { "": 1 },
    [],
  ],
  [cron, "failed but present tick", [events([[60, failedTick]])], { "": 1 }, []],
  [
    cron,
    "missed tick with unrelated and non-production activity",
    [
      events([
        [10 * minute + 1, freshTick],
        [1, "scheduled-exports-completed"],
      ]),
      events([[1, freshTick]], "sample-test-processor"),
    ],
    { "": 0 },
    [""],
  ],
  [cron, "no streams at all", [], { "": 0 }, [""]],
  [daily, "daily idle completion just within grace", dailyPositive, { "": 1 }, []],
  [
    daily,
    "daily failure and a partial completion after previous success expired",
    [
      events([
        [26 * hour + 1, dailyDone, noon],
        [30, "report-detail-retention-completed", noon],
        [10, "processor-daily-failed", noon],
        [5, dailyDone, { cron: "17 15 * * *" }],
      ]),
    ],
    { "": 0 },
    [""],
  ],
  [
    queue,
    "recent empty poll supersedes an older breach",
    [
      events([[5 * minute, queueAge, queuePoll(1, 1200)]], processor, {
        sample_release: "previous",
      }),
      events([[1, queueAge, queuePoll(0, 0)]]),
    ],
    { "": 0 },
    [],
  ],
  [queue, "threshold is exclusive", [events([[1, queueAge, queuePoll(1, 900)]])], { "": 900 }, []],
  [queue, "age exceeds threshold", [events([[1, queueAge, queuePoll(1, 901)]])], { "": 901 }, [""]],
  [
    queue,
    "an observed message younger than one second has age zero",
    [events([[1, queueAge, queuePoll(1, 0)]])],
    { "": 0 },
    [],
  ],
  [
    queue,
    "one missed poll does not empty the window",
    [events([[10 * minute + 1, queueAge, queuePoll(0, 0)]])],
    { "": 0 },
    [],
  ],
  [queue, "no queue stream is not an empty queue", [], {}, []],
  [
    queue,
    "expired, failed and malformed polls are not zero backlog",
    [
      events([
        [20 * minute + 1, queueAge, queuePoll(0, 0)],
        [30, queueAge, queuePoll(1, "invalid")],
        [25, queueAge, queuePoll(1, "Inf")],
        [20, queueAge, queuePoll(1, 0.5)],
        [15, queueAge, queuePoll(1, -1)],
        [10, queueAge, queuePoll(0, 901)],
        [5, queueAge, queuePoll(undefined, 0)],
        [4, queueAge, queuePoll(Number.MAX_SAFE_INTEGER + 1, 0)],
        [3, "ingest-queue-backlog-failed", { ...queuePoll(0, 0), reason: "metrics-unavailable" }],
        [2, queueAge, { ...queuePoll(0, 0), cron: noon.cron }],
      ]),
      {
        stream: { service_name: processor, sample_release: "malformed" },
        values: [[stamp(1), `{"event":"${queueAge}",`]],
      },
    ],
    {},
    [],
  ],
  [
    queue,
    "later failure does not clear the last observed breach inside the freshness window",
    [
      events([
        [5 * minute, queueAge, queuePoll(1, 901)],
        [1, "ingest-queue-backlog-failed", { cron: "*/5 * * * *", reason: "metrics-unavailable" }],
      ]),
    ],
    { "": 901 },
    [""],
  ],
  [
    assessment,
    "persisted result",
    [events([[36 * hour - 1, assessmentTiming, { completed: true }]])],
    { "": 1 },
    [],
  ],
  [
    assessment,
    "stale result plus failed attempt",
    [
      events([
        [36 * hour + 1, assessmentTiming, { completed: true }],
        [1, assessmentTiming, { completed: false }],
      ]),
    ],
    { "": 0 },
    [""],
  ],
  [
    worker,
    "idle and unrelated populations do not create a ratio",
    [
      operations(primary, ["error"], { deployment_environment_name: "test" }),
      operations("sample-unrelated", ["error"]),
      operations(primary, ["error"], {}, "native"),
      operations(secondary, ["unknown"]),
    ],
    {},
    [],
  ],
  [
    worker,
    "healthy, non-throwing operation population",
    [operations(primary, successes(3))],
    { [primary]: 0 },
    [],
  ],
  [
    worker,
    "single sampled exception on a low-volume Worker does not breach",
    [operations(primary, ["error"]), operations(secondary, ["error", ...successes(3)])],
    { [primary]: 0, [secondary]: 0 },
    [],
  ],
  [
    worker,
    "two sampled exceptions on a low-volume Worker still breach",
    [operations(primary, ["error", "error"])],
    { [primary]: 1 },
    [primary],
  ],
  [
    worker,
    "threshold is exclusive",
    [operations(primary, ["error", "error", ...successes(18)])],
    { [primary]: 0.1 },
    [],
  ],
  [
    worker,
    "one Worker breaches without being diluted by another",
    [
      operations(primary, ["error", "error", ...successes(8)]),
      operations(secondary, successes(30)),
      operations(secondary, ["error"], { deployment_environment_name: "test" }),
    ],
    { [primary]: 0.2, [secondary]: 0 },
    [primary],
  ],
];

const day = 24 * hour;
// Translate the daily slots together with the fixture clock. The controller time is
// independent of the observation time; retries keep the original slot.
const currentCycle = Number(evaluationTime / 1_000_000n) - 20 * minute * 1000;
const cycleTime = (daysAgo) => currentCycle - daysAgo * day * 1000;
const legacyProcessor = "dmarc-reporties-processor";

for (const path of ["report-detail", "pre-resolution"]) {
  const kind = `retention-${path}-backlog`;
  const completed = `${path}-retention-completed`;
  const backlog = `${path}-retention-backlog`;
  const measurements = (daysAgo, eligibleAfter, hasMore) => ({
    scheduledTime: cycleTime(daysAgo),
    eligibleAfter,
    hasMore,
  });
  const busy = (age, daysAgo, hasMore = true) => [
    age,
    completed,
    measurements(daysAgo, 3, hasMore),
  ];
  const drained = (age) => [age, completed, measurements(0, 0, false)];
  // Both positive observations are still visible when the next slot drains.
  const old = busy(47 * hour + 30 * minute, 2);
  const previous = busy(day, 1, false);
  const paired = [events([old]), events([previous], processor, { sample_release: "second" })];
  cases.push(
    [
      kind,
      "a single non-draining cycle is not sustained",
      [
        events([busy(19 * minute, 0), [18 * minute, backlog, measurements(0, 3, true)]]),
        events([[18 * minute, backlog, measurements(0, 3, true)]], legacyProcessor),
      ],
      {},
      [],
    ],
    [
      kind,
      "repeated observations across streams in one slot are not two cycles",
      [
        events([busy(19 * minute, 0)]),
        events([busy(1, 0)], processor, { sample_release: "retry" }),
      ],
      {},
      [],
    ],
    [kind, "two distinct consecutive non-draining cycles", paired, { "": 1 }, [""]],
    [
      kind,
      "a replay outside its original slot cannot prove persistence",
      [events([busy(19 * minute, 1), busy(1, 0)])],
      {},
      [],
    ],
    [
      kind,
      "a missing middle cycle does not connect two non-draining cycles",
      [events([old, busy(1, 0)])],
      {},
      [],
    ],
    [
      kind,
      "failed, invalid or legacy observations cannot supply a second cycle",
      [
        events([
          previous,
          [90, `${path}-retention-failed`, measurements(0, 3, true)],
          [80, "processor-daily-completed", noon],
          [70, completed, { eligibleAfter: 3, hasMore: true }],
          [60, completed, { ...measurements(0, 3, true), scheduledTime: "invalid" }],
          [50, backlog, measurements(0, 3, true)],
          [40, completed, measurements(0, 0, true)],
        ]),
        events([busy(30, 0)], legacyProcessor),
        events([busy(20, 0)], "sample-test-processor"),
      ],
      {},
      [],
    ],
    [kind, "quiet is not an observed drain", [], {}, []],
    [
      kind,
      "two observed clean slots are healthy, not sustained backlog",
      [events([[day, completed, measurements(1, 0, false)], drained(1)])],
      { "": 0 },
      [],
    ],
    [
      kind,
      "a later drain clears the pair even with a retry of the drained slot",
      [...paired, events([drained(60), busy(1, 0)], processor, { sample_release: "third" })],
      { "": 0 },
      [],
    ],
    [
      kind,
      "one new busy slot after a drain does not fire",
      [events([[day, completed, measurements(1, 0, false)], busy(1, 0)])],
      {},
      [],
    ],
  );
}

async function verify(origin, index, [kind, name, streams, expected, firing]) {
  const label = `${kind}: ${name}`;
  const uid = kind.startsWith("retention-") ? `dmarc-${kind}` : `dmarc-ops-${kind}`;
  const rule = rules.find((rule) => rule.uid === uid);
  assert.ok(rule, `${label}: expected provisioned rule`);
  const query = rule.queries.find(({ refId }) => refId === rule.condition.refId)?.query;
  assert.ok(query, `${label}: expected a LogQL condition input`);
  const headers = { "X-Scope-OrgID": `scenario-${index}`, "Content-Type": "application/json" };
  if (streams.length > 0) {
    const pushed = await lokiFetch(`${origin}/loki/api/v1/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ streams }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(
      pushed.status,
      204,
      `${label}: push HTTP ${pushed.status}: ${await pushed.text()}`,
    );
  }
  await verifyAt(origin, headers, query, rule, label, expected, firing, evaluationTime);
  if (kind === worker) {
    assert.equal(rule.for, "10m");
    // The fixture population is unchanged between these evaluations: no record enters or ages
    // out of the hour. Check both ends of the hold without having to wait ten minutes.
    await verifyAt(origin, headers, query, rule, label, expected, firing, stamp(10 * minute));
  }
  if (kind === queue) assert.equal(rule.noDataState, "Alerting", `${label}: missing poll`);
  console.log(`PASS ${label}`);
}

async function verifyAt(origin, headers, query, rule, label, expected, firing, time) {
  const params = new URLSearchParams({ query, time: String(time) });
  const response = await lokiFetch(`${origin}/loki/api/v1/query?${params}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${label}: Loki HTTP ${response.status}: ${text}`);
  const { data } = JSON.parse(text);
  assert.equal(data.resultType, "vector", label);
  const result = data.result.map(({ metric, value }) => {
    assert.deepEqual(
      Object.keys(metric),
      rule.uid === `dmarc-ops-${worker}` ? ["service_name"] : [],
      `${label}: only the intended grouping labels`,
    );
    return [metric.service_name ?? "", Number(value[1])];
  });
  assert.equal(result.length, Object.keys(expected).length, label);
  assert.deepEqual(Object.fromEntries(result), expected, label);
  const { operator, threshold } = rule.condition;
  assert.deepEqual(
    result
      .filter(([, value]) => (operator === "gt" ? value > threshold : value < threshold))
      .map(([service]) => service)
      .sort(),
    firing,
    `${label}: threshold breaches`,
  );
}

async function removeContainer(name) {
  try {
    await docker("docker", ["rm", "--force", name], { timeout: 10_000, killSignal: "SIGKILL" });
  } catch (error) {
    if (!String(error.stderr).includes("No such container")) throw error;
  }
}

async function extractLoki(binary, platform) {
  const name = `trustheader-liveness-${randomUUID()}`;
  const options = { signal: AbortSignal.timeout(90_000), killSignal: "SIGKILL" };
  try {
    // Loki 3.5.5's image copies the CGO_ENABLED=0 build to /usr/bin/loki.
    await docker(
      "docker",
      ["create", "--network", "none", "--platform", platform, "--name", name, image],
      options,
    );
    await docker("docker", ["cp", `${name}:/usr/bin/loki`, binary], options);
    await chmod(binary, 0o700);
  } finally {
    await removeContainer(name);
  }
}

async function runLoki(directory, binary) {
  stopped.signal.throwIfAborted();
  const env = { HOME: directory, TMPDIR: directory };
  // Keep only the runner's non-secret orphan-cleanup marker, not its environment.
  if (process.env.RUNNER_TRACKING_ID) env.RUNNER_TRACKING_ID = process.env.RUNNER_TRACKING_ID;
  const holdEvaluations = cases.filter(([kind]) => kind === worker).length;
  const loki = spawn(binary, ["-config.file=loki.yaml"], {
    cwd: directory,
    env,
    stdio: ["ignore", "ignore", "pipe"],
    // Readiness, at most one push and query per case, plus the worker hold evaluations.
    timeout: readinessMs + cases.length * 15_000 + holdEvaluations * 10_000 + 5_000,
    killSignal: "SIGKILL",
  });
  let closed = false;
  let lastLog = "";
  loki.once("error", (error) => stopped.abort(error));
  loki.once("close", (code, signal) => {
    closed = true;
    stopped.abort(new Error(`Isolated Loki exited (${code ?? signal}): ${lastLog}`));
  });
  let origin;
  try {
    const lines = createInterface({ input: loki.stderr });
    lines.on("line", (line) => {
      lastLog = line.slice(0, 1_024);
      // Read the port from the child that bound it, without a free-port race.
      const listener = /msg="server listening on addresses" http=(127\.0\.0\.1:[1-9]\d*) /u.exec(
        line,
      );
      if (listener) origin = `http://${listener[1]}`;
    });
    const readyOrigin = await waitForLoki(() => origin);
    await assertOldFixtureVisible(readyOrigin);
    for (const [index, scenario] of cases.entries()) {
      await verify(readyOrigin, index, scenario);
    }
    stopped.signal.throwIfAborted();
  } finally {
    if (!closed) {
      const done = once(loki, "close", { signal: AbortSignal.timeout(10_000) });
      loki.kill("SIGKILL");
      await done;
    }
  }
}

const architecture = { x64: "amd64", arm64: "arm64" }[process.arch];
assert.ok(
  process.platform === "linux" && architecture,
  "The Loki harness requires Linux x64 or arm64",
);
const directory = await mkdtemp(join(tmpdir(), "liveness-loki-"));
const binary = join(directory, "loki");
const cancel = () => stopped.abort(new Error("Isolated Loki harness interrupted"));
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
try {
  await writeFile(join(directory, "loki.yaml"), config, { mode: 0o600 });
  await extractLoki(binary, `linux/${architecture}`);
  await runLoki(directory, binary);
} finally {
  try {
    await dispatcher.destroy();
  } finally {
    try {
      await rm(directory, { recursive: true, force: true });
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }
}
