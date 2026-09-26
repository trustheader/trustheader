#!/usr/bin/env node
/* global process */

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const classes = [
  "tenant",
  "monitored_domain",
  "ingest_address",
  "identity_role",
  "report",
  "dmarc_row",
  "dmarc_auth_dkim",
  "dmarc_auth_spf",
  "dmarc_override",
  "source",
  "source_label",
  "source_entity",
  "source_entity_address",
  "source_entity_decision",
  "source_decision",
  "assessment_run",
  "assessment_finding",
  "mta_sts_policy",
  "mta_sts_policy_version",
  "tlsrpt_policy",
  "tlsrpt_failure",
  "alert_rule",
  "alert_event",
  "domain_dns_snapshot",
  "domain_dns_snapshot_record",
  "dkim_key_observation",
  "subdomain_observation",
  "registration_state",
  "dependency_state",
  "lockdown_state",
  "spoof_incident",
  "spoof_incident_evidence",
  "spoof_incident_timeline",
];

const collisionChecks = [
  [
    "report",
    "id IN (9001,10001,10002,10003,10004,10005,10006)",
    "tenant_id = 'default' AND policy_domain = 'example.invalid' AND (external_report_id = 'synthetic-report-001' OR external_report_id LIKE 'seed-%')",
  ],
  [
    "dmarc_row",
    "id IN (9101,10101,10102,10103,10104,10105,10106)",
    "tenant_id = 'default' AND (header_from = 'example.invalid' OR header_from LIKE '%.example.invalid') AND source_ip LIKE '192.0.2.%'",
  ],
  [
    "assessment_run",
    "id IN (9201,9202)",
    "tenant_id = 'default' AND domain = 'example.invalid' AND started_at IN ('2026-08-17T18:01:00Z','2026-08-16T18:01:00Z')",
  ],
  [
    "tlsrpt_policy",
    "id IN (9301,10301,10302)",
    "tenant_id = 'default' AND policy_domain = 'example.invalid' AND mx_host LIKE '%.example.invalid'",
  ],
  [
    "alert_rule",
    "id = 9401",
    "tenant_id = 'default' AND rule_type = 'new-source' AND json_extract(config_json, '$._seed') = 'dx-corpus'",
  ],
  [
    "alert_event",
    "id = 9501",
    "tenant_id = 'default' AND domain = 'example.invalid' AND detail = 'Synthetic alert event.'",
  ],
  [
    "mta_sts_policy_version",
    "id IN (10201,10202)",
    "tenant_id = 'default' AND domain = 'example.invalid' AND policy_id IN ('SeedTestingA','SeedTestingB')",
  ],
];

export function parseArguments(args) {
  const allowed = new Set([
    "--deployment-environment",
    "--config",
    "--cwd",
    "--fixture",
    "--local-test-mode",
    "--persist-to",
  ]);
  const result = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!allowed.has(args[i]) || !args[i + 1] || args[i + 1].startsWith("--"))
      throw new Error("seed arguments are invalid");
    if (result[args[i]] !== undefined) throw new Error("seed arguments are duplicated");
    result[args[i]] = args[i + 1];
  }
  if (!["--deployment-environment", "--config", "--cwd", "--fixture"].every((key) => result[key]))
    throw new Error("seed arguments are incomplete");
  if (result["--local-test-mode"] !== undefined && result["--local-test-mode"] !== "true")
    throw new Error("local test mode is invalid");
  if (result["--local-test-mode"] === undefined && result["--persist-to"] !== undefined)
    throw new Error("local persistence requires test mode");
  if (result["--local-test-mode"] === "true" && !result["--persist-to"])
    throw new Error("local test mode requires persistence");
  return result;
}

function allStrings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (value && typeof value === "object") return Object.values(value).flatMap(allStrings);
  return [];
}

export function assertStaging(options, config) {
  if (options["--deployment-environment"] !== "staging")
    throw new Error("seed refused: deployment environment is not staging");
  const processor =
    options["--local-test-mode"] === "true"
      ? (config?.env?.processor ?? config)
      : config?.env?.processor;
  const name = processor?.name;
  const database = processor?.d1_databases?.find((item) => item.binding === "DB")?.database_name;
  const prefix = /^(?:dmarc-reporties|sta-trustheader)(?:-|$)/u;
  if (
    !prefix.test(name ?? "") ||
    !prefix.test(database ?? "") ||
    allStrings(config).some((value) => /(?:^|[^a-z0-9])prd-[a-z0-9-]+/iu.test(value))
  ) {
    throw new Error("seed refused: resolved configuration is not staging-shaped");
  }
}

function wranglerArgs(options, extra) {
  const local = options["--local-test-mode"] === "true";
  return [
    "wrangler",
    "d1",
    "execute",
    "DB",
    local ? "--local" : "--remote",
    "--cwd",
    options["--cwd"],
    "--config",
    options["--config"],
    ...(local ? [] : ["--env", "processor"]),
    ...(local ? ["--persist-to", options["--persist-to"]] : []),
    ...extra,
  ];
}

export async function defaultRun(args, options = {}) {
  const environment = { ...(options.environment ?? process.env) };
  for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"])
    delete environment[name];
  environment.WRANGLER_SEND_METRICS = "false";
  environment.WRANGLER_WRITE_LOGS = "false";
  return new Promise((resolve, reject) => {
    const child = spawn(options.executable ?? "npx", args, {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let size = 0;
    let failed = false;
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        failed = true;
        child.kill();
      } else {
        chunks.push(chunk);
      }
    });
    child.stderr.resume();
    child.on("error", () => reject(new Error("seed D1 command failed")));
    child.on("close", (code) => {
      if (failed || code !== 0) reject(new Error("seed D1 command failed"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function wranglerBatches(output, fileOutput = false) {
  try {
    if (!fileOutput) {
      const parsed = JSON.parse(output);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    for (const match of output.matchAll(/(?:^|\n)([\[{])/gu)) {
      const start = match.index + match[0].length - 1;
      try {
        const parsed = JSON.parse(output.slice(start));
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        // Wrangler may print progress before its JSON payload.
      }
    }
    throw new Error("missing JSON");
  } catch {
    throw new Error("seed D1 count readback is malformed");
  }
}

function rowsFromWrangler(output) {
  return wranglerBatches(output).flatMap((batch) => batch.results ?? batch.result?.results ?? []);
}

async function query(options, run, sql) {
  const output = await run(wranglerArgs(options, ["--command", sql, "--json"]));
  return rowsFromWrangler(output);
}

async function counts(options, run) {
  const rows = [];
  for (let index = 0; index < classes.length; index += 5) {
    const sql = classes
      .slice(index, index + 5)
      .map(
        (table) =>
          `SELECT '${table}' AS class, COUNT(*) AS count FROM ${table} WHERE tenant_id = 'default'`,
      )
      .join(" UNION ALL ");
    rows.push(...(await query(options, run, sql)));
  }
  if (rows.length !== classes.length) throw new Error("seed count readback is incomplete");
  return new Map(rows.map((row) => [row.class, Number(row.count)]));
}

export async function preflight(options, run) {
  const rows = [];
  for (let index = 0; index < collisionChecks.length; index += 5) {
    const sql = collisionChecks
      .slice(index, index + 5)
      .map(
        ([table, ids, own]) =>
          `SELECT '${table}' AS class, COUNT(*) AS count FROM ${table} WHERE ${ids} AND COALESCE((${own}), 0) = 0`,
      )
      .join(" UNION ALL ");
    rows.push(...(await query(options, run, sql)));
  }
  if (rows.length !== collisionChecks.length)
    throw new Error("seed collision readback is incomplete");
  for (const row of rows) {
    if (
      !collisionChecks.some(([table]) => table === row.class) ||
      !Number.isSafeInteger(Number(row.count))
    )
      throw new Error("seed collision readback is malformed");
    if (Number(row.count) > 0)
      throw new Error(
        `seed refused: ${row.class} has ${row.count} non-corpus numeric-id collision(s)`,
      );
  }
}

async function api(base, environment, fetcher, path, method = "GET", body) {
  let response;
  try {
    response = await fetcher(new URL(path, base), {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: {
        "CF-Access-Client-Id": environment.CF_ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": environment.CF_ACCESS_CLIENT_SECRET,
        ...(base.hostname === "127.0.0.1" || base.hostname === "localhost"
          ? { "cf-access-jwt-assertion": environment.E2E_LOCAL_ACCESS_ASSERTION }
          : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error("seed product request failed");
  }
  if (!response.ok) throw new Error(`seed product request failed with HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error("seed product response is not JSON");
  }
}

export async function ensureDomain(base, environment, fetcher) {
  const domain = environment.SEED_MONITORED_DOMAIN?.trim();
  if (!domain) throw new Error("seed refused: SEED_MONITORED_DOMAIN is missing");
  const list = await api(base, environment, fetcher, "/api/v1/domains");
  if (!Array.isArray(list?.data?.domains)) throw new Error("seed domain readback is malformed");
  let row = list.data.domains.find((item) => item.domain === domain);
  let created = 0;
  if (!row) {
    await api(base, environment, fetcher, "/api/v1/domains", "POST", {
      domain,
      ingestMode: "central",
    });
    created = 1;
    const updated = await api(base, environment, fetcher, "/api/v1/domains");
    row = updated?.data?.domains?.find((item) => item.domain === domain);
  }
  if (row?.isActive !== true)
    throw new Error("seed monitored domain is absent or inactive after readback");
  return created;
}

function isCorpusSchedule(schedule) {
  return (
    schedule?.scope?.kind === "policy-domain" &&
    schedule.scope.policyDomain === "example.invalid" &&
    schedule.cadence?.unit === "day" &&
    schedule.cadence.interval === 1 &&
    schedule.cadence.atUtc === "00:07"
  );
}

/** Yields each corpus schedule with whether it holds an artifact; other schedules are skipped. */
async function* corpusScheduleEntries(base, environment, fetcher) {
  let cursor = null;
  const seen = new Set();
  do {
    const list = await api(
      base,
      environment,
      fetcher,
      `/api/v1/scheduled-exports${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
    );
    const schedules = list?.data?.schedules;
    if (!Array.isArray(schedules)) throw new Error("seed schedule readback is malformed");
    for (const schedule of schedules) {
      if (!isCorpusSchedule(schedule)) continue;
      const detail = await api(
        base,
        environment,
        fetcher,
        `/api/v1/scheduled-exports/${encodeURIComponent(schedule.scheduleId)}`,
      );
      yield { schedule, hasArtifacts: detail?.data?.artifacts?.length > 0 };
    }
    const next = list?.data?.nextCursor;
    if (next !== null && next !== undefined && (typeof next !== "string" || seen.has(next)))
      throw new Error("seed schedule cursor readback is malformed");
    cursor = next ?? null;
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
}

async function completedSchedule(base, environment, fetcher) {
  // Only a corpus schedule counts: an unrelated schedule with artifacts cannot be
  // paused by the seed, so it cannot provide the paused-with-downloads state.
  let pendingSeedSchedule = null;
  for await (const { schedule, hasArtifacts } of corpusScheduleEntries(
    base,
    environment,
    fetcher,
  )) {
    if (hasArtifacts) return { completed: true, scheduleId: schedule.scheduleId };
    pendingSeedSchedule = schedule;
  }
  return { completed: false, pendingSeedSchedule };
}

async function setScheduleEnabled(base, environment, fetcher, scheduleId, enabled) {
  const updated = await api(
    base,
    environment,
    fetcher,
    `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`,
    "PATCH",
    { enabled },
  );
  if (updated?.data?.schedule?.enabled !== enabled)
    throw new Error(`seed schedule ${enabled ? "resume" : "pause"} readback is malformed`);
}

export async function ensureExport(
  base,
  environment,
  fetcher,
  now = new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  const existing = await completedSchedule(base, environment, fetcher);
  if (existing.completed) return 0;
  let scheduleId = existing.pendingSeedSchedule?.scheduleId ?? null;
  let scheduleCreated = 0;
  if (scheduleId === null) {
    const anchor = new Date(now);
    anchor.setUTCDate(anchor.getUTCDate() - 2);
    anchor.setUTCHours(0, 7, 0, 0);
    const created = await api(base, environment, fetcher, "/api/v1/scheduled-exports", "POST", {
      scope: { kind: "policy-domain", policyDomain: "example.invalid" },
      cadence: { unit: "day", interval: 1, atUtc: "00:07" },
      anchorAt: anchor.toISOString(),
      enabled: true,
    });
    scheduleId = created?.data?.schedule?.scheduleId;
    scheduleCreated = 1;
  } else if (existing.pendingSeedSchedule.enabled === false) {
    // A paused corpus schedule never produces its artifact; resume it so the
    // wait below can complete, and pauseCorpusExports pauses it again after.
    await setScheduleEnabled(base, environment, fetcher, scheduleId, true);
  }
  if (typeof scheduleId !== "string")
    throw new Error("seed schedule creation readback is malformed");
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    const detail = await api(
      base,
      environment,
      fetcher,
      `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`,
    );
    if (detail?.data?.artifacts?.length > 0) return scheduleCreated;
    await sleep(15_000);
  }
  throw new Error("seed export artifact did not complete within 15 minutes");
}

/**
 * The deployed schedule journey needs a selected schedule that offers Resume
 * and still lists completed downloads. Pause each corpus schedule that already
 * holds an artifact; leave every other schedule untouched.
 */
export async function pauseCorpusExports(base, environment, fetcher) {
  const toPause = [];
  let pausedWithArtifacts = 0;
  for await (const { schedule, hasArtifacts } of corpusScheduleEntries(
    base,
    environment,
    fetcher,
  )) {
    if (!hasArtifacts) continue;
    if (schedule.enabled === true) toPause.push(schedule.scheduleId);
    else if (schedule.enabled === false) pausedWithArtifacts += 1;
    else throw new Error("seed schedule readback is malformed");
  }
  for (const scheduleId of toPause) {
    await setScheduleEnabled(base, environment, fetcher, scheduleId, false);
  }
  return { paused: toPause.length, pausedWithArtifacts: pausedWithArtifacts + toPause.length };
}

/**
 * The inbound setup page renders its capture panel only for an enabled inbound
 * channel. Enable one when none is enabled; never add a second channel.
 */
export async function ensureInboundSetup(base, environment, fetcher) {
  const setup = await api(base, environment, fetcher, "/api/v1/inbound/setup");
  const data = setup?.data;
  if (typeof data?.enabled !== "boolean" || !Array.isArray(data.channels))
    throw new Error("seed inbound setup readback is malformed");
  if (data.enabled) return 0;
  const existing = data.channels[0];
  const updated = await api(
    base,
    environment,
    fetcher,
    "/api/v1/inbound/setup",
    "POST",
    existing === undefined
      ? { providerPath: "microsoft-365" }
      : { providerPath: existing.providerPath, channelId: existing.channelId },
  );
  if (
    updated?.data?.enabled !== true ||
    !Array.isArray(updated.data.channels) ||
    updated.data.channels.length === 0
  )
    throw new Error("seed inbound setup is not enabled after readback");
  return 1;
}

export async function seedStaging(options, dependencies = {}) {
  const read = dependencies.readFile ?? readFile;
  const run = dependencies.run ?? defaultRun;
  const fetcher = dependencies.fetch ?? globalThis.fetch;
  const environment = dependencies.environment ?? process.env;
  let config;
  try {
    config = JSON.parse(await read(options["--config"], "utf8"));
  } catch {
    throw new Error("seed resolved configuration is invalid JSON");
  }
  assertStaging(options, config);
  const fixture = await read(options["--fixture"], "utf8");
  if (/\bDELETE\s+FROM\b/iu.test(fixture))
    throw new Error("seed refused: fixture contains a delete");
  let base;
  try {
    base = new URL(environment.E2E_BASE_URL ?? "");
  } catch {
    throw new Error("seed base URL must be an HTTPS origin");
  }
  if (
    (options["--local-test-mode"] === "true"
      ? base.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(base.hostname)
      : base.protocol !== "https:") ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new Error("seed base URL must be an HTTPS origin");
  for (const key of ["CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET", "SEED_MONITORED_DOMAIN"]) {
    if (!environment[key]?.trim()) throw new Error(`seed refused: ${key} is missing`);
  }
  if (options["--local-test-mode"] === "true" && !environment.E2E_LOCAL_ACCESS_ASSERTION?.trim())
    throw new Error("seed refused: local access assertion is missing");
  await preflight(options, run);
  const before = await counts(options, run);
  const fileBatches = wranglerBatches(
    await run(wranglerArgs(options, ["--file", options["--fixture"], "--json"])),
    true,
  );
  const directRows = fileBatches.flatMap((batch) => batch.results ?? batch.result?.results ?? []);
  const expectedMarkers = [
    ...fixture.matchAll(/^SELECT '[a-z_]+' AS seed_class, changes\(\) AS direct_changes;$/gmu),
  ].length;
  if (expectedMarkers !== 42) throw new Error("seed direct-change readback is incomplete");
  let directByClass;
  let totalWritten;
  if (directRows.length === expectedMarkers) {
    directByClass = new Map(classes.map((table) => [table, 0]));
    for (const row of directRows) {
      const changeCount = Number(row.direct_changes);
      if (
        !directByClass.has(row.seed_class) ||
        !Number.isSafeInteger(changeCount) ||
        changeCount < 0
      )
        throw new Error("seed direct-change readback is malformed");
      directByClass.set(row.seed_class, directByClass.get(row.seed_class) + changeCount);
    }
    totalWritten = [...directByClass.values()].reduce((sum, count) => sum + count, 0);
  } else {
    const batch = fileBatches.length === 1 ? fileBatches[0] : undefined;
    const summary = directRows.length === 1 ? directRows[0] : undefined;
    totalWritten = Number(summary?.["Rows written"]);
    if (
      !Number.isSafeInteger(totalWritten) ||
      totalWritten < 0 ||
      totalWritten !== Number(batch?.meta?.rows_written) ||
      !Number.isSafeInteger(Number(summary?.["Total queries executed"]))
    )
      throw new Error("seed D1 file summary is malformed");
  }
  const after = await counts(options, run);
  const result = {};
  let totalCreated = 0;
  for (const table of classes) {
    const created = after.get(table) - before.get(table);
    if (!Number.isSafeInteger(created) || created < 0)
      throw new Error(`seed ${table} count readback decreased`);
    totalCreated += created;
    if (directByClass) {
      const updated = directByClass.get(table) - created;
      if (!Number.isSafeInteger(updated) || updated < 0)
        throw new Error(`seed ${table} direct-change readback is inconsistent`);
      result[table] = { before: before.get(table), after: after.get(table), created, updated };
    } else {
      result[table] = { before: before.get(table), after: after.get(table), created };
    }
  }
  const totalUpdated = totalWritten - totalCreated;
  if (!Number.isSafeInteger(totalUpdated) || totalUpdated < 0)
    throw new Error("seed D1 file summary is inconsistent");
  const domainCreated = await ensureDomain(base, environment, fetcher);
  const exportCreated = await ensureExport(base, environment, fetcher);
  const exportPause = await pauseCorpusExports(base, environment, fetcher);
  const inboundEnabled = await ensureInboundSetup(base, environment, fetcher);
  return {
    classes: result,
    totals: { created: totalCreated, updated: totalUpdated },
    domainCreated,
    exportCreated,
    exportPaused: exportPause.paused,
    exportPausedWithArtifacts: exportPause.pausedWithArtifacts,
    inboundEnabled,
  };
}

async function main() {
  const result = await seedStaging(parseArguments(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "seed failed"}\n`);
    process.exitCode = 1;
  });
}
