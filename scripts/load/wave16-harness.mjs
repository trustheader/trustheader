#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const MARKER = "wave16";
const TENANT = "wave16-load";
const REPORTING_DOMAIN = "wave16.invalid";
const POLICY_DOMAIN = "load.wave16.invalid";
const TOKEN = createHash("sha256").update("wave16-load-token").digest("hex").slice(0, 48);
const MAX_DECOMPRESSED_BYTES = 25 * 1024 * 1024;

const die = (message) => {
  throw new Error(message);
};

function argumentsMap(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!name.startsWith("--")) continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) die(`Missing value for ${name}`);
    values.set(name.slice(2), value);
    index += 1;
  }
  return values;
}

function required(values, name) {
  const value = values.get(name);
  if (value === undefined || value === "") die(`--${name} is required`);
  return value;
}

function positive(values, name, fallback) {
  const value = Number(values.get(name) ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) die(`--${name} must be a positive integer`);
  return value;
}

function nonNegative(values, name, fallback) {
  const candidate = values.get(name) ?? fallback;
  if (candidate === undefined) return undefined;
  const value = Number(candidate);
  if (!Number.isSafeInteger(value) || value < 0) die(`--${name} must be a non-negative integer`);
  return value;
}

function nonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) die(`${name} must be a non-negative integer`);
  return value;
}

function boolean(values, name, fallback) {
  const value = values.get(name);
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  die(`--${name} must be true or false`);
}

function marked(value, name) {
  if (!value.toLowerCase().includes(MARKER)) die(`${name} must contain ${MARKER}`);
  return value;
}

function runId(value) {
  if (!/^wave16-[a-z0-9-]{3,80}$/u.test(value)) die("--run-id must begin with wave16-");
  return value;
}

function record(index) {
  return `  <record>\n    <row><source_ip>203.0.113.${String((index % 250) + 1)}</source_ip><count>1</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>\n    <identifiers><header_from>${POLICY_DOMAIN}</header_from><envelope_from>${POLICY_DOMAIN}</envelope_from></identifiers>\n    <auth_results><dkim><domain>${POLICY_DOMAIN}</domain><selector>wave16</selector><result>pass</result></dkim><spf><domain>${POLICY_DOMAIN}</domain><scope>mfrom</scope><result>pass</result></spf></auth_results>\n  </record>`;
}

function aggregateXml(reportId, recordCount) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">\n  <report_metadata><org_name>Wave 16 isolated load generator</org_name><email>reports@${REPORTING_DOMAIN}</email><report_id>${reportId}</report_id><date_range><begin>1786924800</begin><end>1787011200</end></date_range></report_metadata>\n  <policy_published><domain>${POLICY_DOMAIN}</domain><adkim>r</adkim><aspf>r</aspf><p>none</p><sp>none</sp><fo>0</fo></policy_published>\n${Array.from({ length: recordCount }, (_, index) => record(index)).join("\n")}\n</feedback>\n`;
}

function mimeMessage(gzip, reportId) {
  const boundary = "wave16-boundary";
  const encoded = gzip.toString("base64").replace(/.{1,76}/gu, "$&\r\n");
  return Buffer.from(
    [
      `From: reports@${REPORTING_DOMAIN}`,
      `To: reports+${TOKEN}@${REPORTING_DOMAIN}`,
      `Message-ID: <${reportId}@${REPORTING_DOMAIN}>`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Wave 16 isolated aggregate load payload.",
      `--${boundary}`,
      `Content-Type: application/gzip; name="${reportId}.xml.gz"`,
      "Content-Transfer-Encoding: base64",
      "",
      encoded,
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
}

function payload(id, kind, sequence, records) {
  const reportId = `${id}-${kind}-${String(sequence).padStart(6, "0")}`;
  const xml = Buffer.from(aggregateXml(reportId, records));
  const gzip = gzipSync(xml, { level: 9 });
  return {
    reportId,
    xmlBytes: xml.byteLength,
    gzipBytes: gzip.byteLength,
    raw: mimeMessage(gzip, reportId),
  };
}

function message(key, raw, reportId, receivedAt) {
  return {
    tenantId: TENANT,
    r2Key: key,
    reportTypeHint: "dmarc-aggregate",
    envelopeFrom: `reports@${REPORTING_DOMAIN}`,
    envelopeTo: `reports+${TOKEN}@${REPORTING_DOMAIN}`,
    messageId: `<${reportId}@${REPORTING_DOMAIN}>`,
    receivedAt,
    rawSize: raw.byteLength,
    sha256: createHash("sha256").update(raw).digest("hex"),
    recipientIdentity: {
      kind: "central-token",
      reportToken: TOKEN,
      recipientDomain: REPORTING_DOMAIN,
    },
    ingestOrigin: "smtp",
  };
}

function key(id, kind, sequence, runDate) {
  return `raw/dmarc-aggregate/${runDate}/${id}-${kind}-${String(sequence).padStart(6, "0")}.eml`;
}

function largeRecords(id, targetBytes, ceiling) {
  if (targetBytes >= ceiling) die("--large-target-bytes must be below --max-decompressed-bytes");
  const first = payload(id, "large", 1, 1);
  const second = payload(id, "large", 1, 2);
  return Math.max(
    1,
    Math.floor((targetBytes - first.xmlBytes) / (second.xmlBytes - first.xmlBytes)),
  );
}

export async function generateCorpus(options) {
  const output = resolve(options.out);
  const id = runId(options.runId);
  const receivedAt = (options.now ?? new Date()).toISOString();
  const runDate = receivedAt.slice(0, 10);
  const total = nonNegativeInteger(
    options.normalCount ?? options.productionVolume * options.multiplier,
    "normalCount",
  );
  const largeCount = nonNegativeInteger(options.largeCount ?? 1, "largeCount");
  const includeDuplicateProbe = options.includeDuplicateProbe ?? true;
  if (total + largeCount === 0) die("Corpus must contain at least one report");
  const records = largeRecords(id, options.largeTargetBytes, options.maxDecompressedBytes);
  await mkdir(output, { recursive: true });
  const entries = [];
  for (let sequence = 1; sequence <= total; sequence += 1) {
    const item = payload(id, "normal", sequence, 1);
    const filename = `${id}-normal-${String(sequence).padStart(6, "0")}.eml`;
    const objectKey = key(id, "normal", sequence, runDate);
    await writeFile(resolve(output, filename), item.raw);
    entries.push({
      kind: "normal",
      filename,
      key: objectKey,
      reportId: item.reportId,
      xmlBytes: item.xmlBytes,
      gzipBytes: item.gzipBytes,
      message: message(objectKey, item.raw, item.reportId, receivedAt),
    });
  }
  let firstLarge;
  for (let sequence = 1; sequence <= largeCount; sequence += 1) {
    const large = payload(id, "large", sequence, records);
    if (large.xmlBytes >= options.maxDecompressedBytes)
      die("Large report reached the hostile-input ceiling");
    const largeFilename = `${id}-large-${String(sequence).padStart(6, "0")}.eml`;
    const largeKey = key(id, "large", sequence, runDate);
    await writeFile(resolve(output, largeFilename), large.raw);
    const entry = {
      kind: "large",
      filename: largeFilename,
      key: largeKey,
      reportId: large.reportId,
      xmlBytes: large.xmlBytes,
      gzipBytes: large.gzipBytes,
      message: message(largeKey, large.raw, large.reportId, receivedAt),
    };
    firstLarge ??= entry;
    entries.push(entry);
  }
  const duplicate = includeDuplicateProbe ? entries[0] : undefined;
  const manifest = {
    schema: "wave16-isolated-load-manifest-v1",
    runId: id,
    marker: MARKER,
    productionVolume: options.productionVolume,
    multiplier: options.multiplier,
    statedLoadReports: total,
    normalCount: total,
    expectedUniqueReports: entries.length,
    expectedQueuePublishes: entries.length + (duplicate === undefined ? 0 : 1),
    duplicateProbe:
      duplicate === undefined ? null : { key: duplicate.key, reportId: duplicate.reportId },
    large: {
      count: largeCount,
      key: firstLarge?.key ?? null,
      records,
      decompressedBytes: firstLarge?.xmlBytes ?? 0,
      compressedBytes: firstLarge?.gzipBytes ?? 0,
      rawMessageBytes: firstLarge?.message.rawSize ?? 0,
      maxDecompressedBytes: options.maxDecompressedBytes,
    },
    tenant: { id: TENANT, policyDomain: POLICY_DOMAIN, reportingDomain: REPORTING_DOMAIN },
    entries,
  };
  await writeFile(resolve(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(resolve(output, "seed.sql"), seedSql(receivedAt));
  await writeFile(resolve(output, "measure.sql"), measureSql(id));
  await writeFile(
    resolve(output, "upload-plan.tsv"),
    `${entries.map((entry) => `${entry.key}\t${resolve(output, entry.filename)}`).join("\n")}\n`,
  );
  await writeFile(resolve(output, "upload.sh"), uploadScript(output));
  await writeFile(
    resolve(output, "submit.sh"),
    `#!/bin/sh\nset -eu\nnode scripts/load/wave16-harness.mjs submit --manifest "${resolve(output, "manifest.json")}"\n`,
  );
  return manifest;
}

function seedSql(receivedAt) {
  return `INSERT INTO tenant (tenant_id, name, created_at) VALUES ('${TENANT}', 'Wave 16 isolated load', '${receivedAt}');\nINSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES ('${TENANT}', '${POLICY_DOMAIN}', '${receivedAt}', 'central', '${TOKEN}', 1);\nINSERT INTO ingest_address (tenant_id, policy_domain, ingest_mode, address_kind, address_key, state, created_at, updated_at) VALUES ('${TENANT}', '${POLICY_DOMAIN}', 'central', 'central-token', '${TOKEN}', 'active', '${receivedAt}', '${receivedAt}');\n`;
}

function measureSql(id) {
  return `SELECT COUNT(*) AS stored_reports, COALESCE(SUM(record_count), 0) AS stored_report_records FROM report WHERE tenant_id = '${TENANT}' AND instr(r2_key, '/${id}-') > 0;\nSELECT COUNT(*) AS stored_dmarc_rows, COALESCE(SUM(count), 0) AS stored_messages FROM dmarc_row WHERE tenant_id = '${TENANT}';\nSELECT kind, error_code, attempt_count, reprocess_status, COUNT(*) AS rows FROM ingest_triage WHERE tenant_id = '${TENANT}' AND instr(r2_key, '/${id}-') > 0 GROUP BY kind, error_code, attempt_count, reprocess_status ORDER BY rows DESC;\nSELECT r2_key, record_count, received_at FROM report WHERE tenant_id = '${TENANT}' AND instr(r2_key, '/${id}-large-') > 0;\n`;
}

function uploadScript(output) {
  const plan = resolve(output, "upload-plan.tsv");
  return `#!/bin/sh\nset -eu\n: "\${W16_ARCHIVE_BUCKET:?Set W16_ARCHIVE_BUCKET to the isolated wave16 R2 bucket}"\ncase "$W16_ARCHIVE_BUCKET" in *wave16*) ;; *) echo 'Refusing an unmarked archive bucket' >&2; exit 2 ;; esac\ntab=$(printf '\\011')\nwhile IFS="$tab" read -r object file; do\n  case "$object" in *wave16*) ;; *) echo 'Refusing an unmarked object key' >&2; exit 2 ;; esac\n  npx wrangler r2 object put "$W16_ARCHIVE_BUCKET/$object" --remote --file "$file" --content-type message/rfc822 </dev/null\ndone < "${plan}"\n`;
}

export async function submit(manifestPath, options = {}) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.schema !== "wave16-isolated-load-manifest-v1") die("Unsupported manifest schema");
  const account = environment("W16_ACCOUNT_ID");
  const queue = environment("W16_QUEUE_ID");
  const token = environment("CLOUDFLARE_API_TOKEN");
  const duplicate = manifest.duplicateProbe;
  const messages = [
    ...manifest.entries.map((entry) => entry.message),
    ...(duplicate === null
      ? []
      : [
          manifest.entries.find(
            (entry) => entry.key === duplicate.key && entry.reportId === duplicate.reportId,
          )?.message,
        ]),
  ];
  if (messages.some((entry) => entry === undefined)) die("Duplicate probe is not in the manifest");
  const progressPath = resolve(dirname(manifestPath), "submission-progress.json");
  const fetchImpl = options.fetchImpl ?? fetch;
  let submittedCount = 0;
  await persistSubmissionProgress(progressPath, manifest.runId, submittedCount, messages.length);
  for (const body of messages) {
    if (!body.r2Key.includes(MARKER)) die("Refusing an unmarked queue message");
    try {
      const response = await fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/queues/${encodeURIComponent(queue)}/messages`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ body }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok || (await response.json()).success !== true)
        die(`Queue publish failed with HTTP ${response.status}; no automatic retry was attempted.`);
      submittedCount += 1;
      await persistSubmissionProgress(
        progressPath,
        manifest.runId,
        submittedCount,
        messages.length,
      );
    } catch (error) {
      await persistSubmissionProgress(
        progressPath,
        manifest.runId,
        submittedCount,
        messages.length,
      );
      throw error;
    }
  }
  console.log(
    `Submitted ${String(messages.length)} Wave 16 queue messages without client retries.`,
  );
}

function persistSubmissionProgress(path, runIdValue, submittedCount, expectedCount) {
  return writeFile(
    path,
    `${JSON.stringify({
      schema: "wave16-submission-progress-v1",
      runId: runIdValue,
      submittedCount,
      expectedCount,
      updatedAt: new Date().toISOString(),
    })}\n`,
  );
}

function environment(name) {
  const value = process.env[name];
  if (value === undefined || value === "")
    die(`Set ${name}; the harness does not store credentials.`);
  return value;
}

async function renderConfig(values) {
  const repositoryRoot = process.cwd();
  const config = {
    compatibility_date: "2026-08-17",
    name: marked(required(values, "worker"), "--worker"),
    main: resolve(repositoryRoot, "scripts/load/wave16-processor-entry.ts"),
    workers_dev: false,
    preview_urls: false,
    observability: {
      logs: { enabled: true, head_sampling_rate: 1, persist: true },
      traces: { enabled: true, head_sampling_rate: 1, persist: true },
    },
    d1_databases: [
      {
        binding: "DB",
        database_name: marked(required(values, "database-name"), "--database-name"),
        database_id: required(values, "database-id"),
        migrations_dir: resolve(repositoryRoot, "migrations"),
      },
    ],
    r2_buckets: [
      {
        binding: "ARCHIVE",
        bucket_name: marked(required(values, "archive-bucket"), "--archive-bucket"),
      },
      {
        binding: "REFERENCE_DATA",
        bucket_name: marked(required(values, "reference-bucket"), "--reference-bucket"),
      },
    ],
    kv_namespaces: [{ binding: "CACHE", id: required(values, "cache-id") }],
    queues: {
      producers: [
        { binding: "INGEST_QUEUE", queue: marked(required(values, "queue"), "--queue") },
        { binding: "INGEST_DLQ", queue: marked(required(values, "dlq"), "--dlq") },
      ],
      consumers: [
        {
          queue: required(values, "queue"),
          max_batch_size: positive(values, "max-batch-size", 10),
          max_batch_timeout: 1,
          max_retries: 5,
          retry_delay: 30,
          dead_letter_queue: required(values, "dlq"),
        },
      ],
    },
    limits: {
      cpu_ms: positive(values, "cpu-ms", 30_000),
      subrequests: positive(values, "subrequests", 10_000),
    },
    durable_objects: {
      bindings: [{ name: "TENANT_COORDINATOR", class_name: "TenantCoordinator" }],
    },
    migrations: [{ tag: "wave16-v1", new_sqlite_classes: ["TenantCoordinator"] }],
    vars: {
      REPORTING_DOMAIN,
      NOTIFICATION_FROM_ADDRESS: `alerts@${REPORTING_DOMAIN}`,
      APPLICATION_BASE_URL: `https://${REPORTING_DOMAIN}`,
      DEFAULT_TENANT_ID: TENANT,
      DETAIL_RETENTION_DAYS: "730",
      FAILURE_REPORT_RETENTION_DAYS: "7",
      MAX_RAW_REPORT_BYTES: String(MAX_DECOMPRESSED_BYTES),
      MAX_DECOMPRESSED_BYTES: String(MAX_DECOMPRESSED_BYTES),
      BLOCKLIST_ENABLED: "false",
      LOOKALIKE_ENABLED: "false",
      LOOKALIKE_MAX_DOMAINS: "1",
      LOOKALIKE_CT_QUERY_BUDGET: "1",
      LOOKALIKE_COMMUNITY_ENDPOINT: "https://crt.sh/",
      DNS_RESOLVER_PRIMARY: "https://dns.google/resolve",
      DNS_RESOLVER_SECONDARY: "https://cloudflare-dns.com/dns-query",
    },
  };
  await writeFile(resolve(required(values, "out")), `${JSON.stringify(config, null, 2)}\n`);
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const values = argumentsMap(argv);
  if (command === "generate")
    return generateCorpus({
      out: required(values, "out"),
      runId: runId(
        values.get("run-id") ??
          `wave16-${new Date()
            .toISOString()
            .replace(/[^0-9]/gu, "")
            .slice(0, 14)}`,
      ),
      productionVolume: positive(values, "production-volume"),
      multiplier: positive(values, "multiplier"),
      normalCount: nonNegative(values, "normal-count", undefined),
      largeCount: nonNegative(values, "large-count", 1),
      includeDuplicateProbe: boolean(values, "duplicate-probe", true),
      maxDecompressedBytes: boundedDecompressedBytes(values),
      largeTargetBytes: positive(values, "large-target-bytes", 20_000_000),
    });
  if (command === "submit") return submit(resolve(required(values, "manifest")));
  if (command === "render-config") return renderConfig(values);
  die("Usage: generate, submit, or render-config");
}

function boundedDecompressedBytes(values) {
  const value = positive(values, "max-decompressed-bytes", MAX_DECOMPRESSED_BYTES);
  if (value > MAX_DECOMPRESSED_BYTES)
    die(`--max-decompressed-bytes may not exceed ${String(MAX_DECOMPRESSED_BYTES)}`);
  return value;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename))
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
