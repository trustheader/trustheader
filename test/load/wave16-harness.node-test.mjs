import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

import { generateCorpus, submit } from "../../scripts/load/wave16-harness.mjs";

const execFile = promisify(execFileCallback);

test("Wave 16 corpus marks each identity and keeps the large payload below the hardening ceiling", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-"));
  try {
    const manifest = await generateCorpus({
      out: directory,
      runId: "wave16-node-test",
      productionVolume: 2,
      multiplier: 3,
      maxDecompressedBytes: 1_000_000,
      largeTargetBytes: 750_000,
      now: new Date("2027-03-04T05:06:07.000Z"),
    });
    assert.equal(manifest.statedLoadReports, 6);
    assert.equal(manifest.expectedUniqueReports, 7);
    assert.equal(manifest.expectedQueuePublishes, 8);
    assert.ok(manifest.large.decompressedBytes < manifest.large.maxDecompressedBytes);
    assert.ok(manifest.entries.every((entry) => entry.key.includes("/2027-03-04/")));
    assert.ok(
      manifest.entries.every((entry) => entry.message.receivedAt === "2027-03-04T05:06:07.000Z"),
    );
    const measurement = await readFile(join(directory, "measure.sql"), "utf8");
    assert.match(measurement, /instr\(r2_key,/u);
    assert.doesNotMatch(measurement, /LIKE/u);
    for (const entry of manifest.entries) {
      assert.match(entry.key, /wave16/u);
      assert.match(entry.reportId, /^wave16-/u);
      assert.equal(entry.message.recipientIdentity.kind, "central-token");
      assert.deepEqual(Object.keys(entry.message).sort(), [
        "envelopeFrom",
        "envelopeTo",
        "ingestOrigin",
        "messageId",
        "r2Key",
        "rawSize",
        "receivedAt",
        "recipientIdentity",
        "reportTypeHint",
        "sha256",
        "tenantId",
      ]);
      const raw = await readFile(join(directory, entry.filename), "utf8");
      const encoded = raw.slice(
        raw.indexOf("base64\r\n\r\n") + 10,
        raw.lastIndexOf("--wave16-boundary--"),
      );
      const xml = gunzipSync(Buffer.from(encoded.replace(/\s/gu, ""), "base64")).toString("utf8");
      assert.doesNotMatch(xml, /<!DOCTYPE|<!ENTITY/iu);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wave 16 upload script splits generated records on a real portable tab", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-upload-"));
  try {
    const manifest = await generateCorpus({
      out: directory,
      runId: "wave16-upload-test",
      productionVolume: 1,
      multiplier: 1,
      maxDecompressedBytes: 1_000_000,
      largeTargetBytes: 750_000,
    });
    const upload = await readFile(join(directory, "upload.sh"), "utf8");
    const uploadPlan = await readFile(join(directory, "upload-plan.tsv"), "utf8");
    assert.match(upload, /tab=\$\(printf '\\011'\)/u);
    assert.match(upload, /IFS="\$tab" read -r object file/u);
    assert.match(upload, /done < .*upload-plan\.tsv/u);
    assert.match(upload, /<\/dev\/null/u);
    assert.doesNotMatch(upload, /\| while/u);
    assert.doesNotMatch(upload, /IFS='\\t'/u);
    assert.equal(uploadPlan.trim().split("\n").length, manifest.entries.length);

    const capture = join(directory, "npx-arguments.txt");
    const fakeBin = join(directory, "bin");
    await (await import("node:fs/promises")).mkdir(fakeBin);
    await (await import("node:fs/promises")).writeFile(
      join(fakeBin, "npx"),
      '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$W16_CAPTURE"\n',
      { mode: 0o755 },
    );
    await execFile("sh", [join(directory, "upload.sh")], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        W16_ARCHIVE_BUCKET: "wave16-upload-test-archive",
        W16_CAPTURE: capture,
      },
    });
    const captured = await readFile(capture, "utf8");
    assert.equal((captured.match(/^wrangler$/gmu) ?? []).length, manifest.entries.length);
    assert.doesNotMatch(captured, /\t/u);
    assert.match(captured, /wave16-upload-test-archive\/raw\/dmarc-aggregate/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wave 16 corpus can produce only multiple unique large reports without a duplicate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-large-count-"));
  try {
    const manifest = await generateCorpus({
      out: directory,
      runId: "wave16-large-count-test",
      productionVolume: 1,
      multiplier: 1,
      normalCount: 0,
      largeCount: 3,
      includeDuplicateProbe: false,
      maxDecompressedBytes: 1_000_000,
      largeTargetBytes: 750_000,
      now: new Date("2027-03-04T05:06:07.000Z"),
    });
    assert.equal(manifest.normalCount, 0);
    assert.equal(manifest.large.count, 3);
    assert.equal(manifest.entries.length, 3);
    assert.equal(new Set(manifest.entries.map((entry) => entry.key)).size, 3);
    assert.ok(manifest.entries.every((entry) => entry.kind === "large"));
    assert.equal(manifest.duplicateProbe, null);
    assert.equal(manifest.expectedQueuePublishes, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wave 16 corpus rejects invalid direct report counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-invalid-count-"));
  try {
    await assert.rejects(
      generateCorpus({
        out: directory,
        runId: "wave16-invalid-count-test",
        productionVolume: 1,
        multiplier: 1,
        normalCount: -1,
        largeCount: 1,
        maxDecompressedBytes: 1_000_000,
        largeTargetBytes: 750_000,
      }),
      /normalCount must be a non-negative integer/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wave 16 config leaves the DLQ unconsumed for operator evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-config-"));
  try {
    const output = join(directory, "wrangler.jsonc");
    await execFile(process.execPath, [
      "scripts/load/wave16-harness.mjs",
      "render-config",
      "--out",
      output,
      "--worker",
      "wave16-config-worker",
      "--database-name",
      "wave16-config-db",
      "--database-id",
      "synthetic-db-id",
      "--archive-bucket",
      "wave16-config-archive",
      "--reference-bucket",
      "wave16-config-reference",
      "--queue",
      "wave16-config-queue",
      "--dlq",
      "wave16-config-dlq",
      "--cache-id",
      "synthetic-cache-id",
      "--max-batch-size",
      "10",
      "--cpu-ms",
      "12345",
      "--subrequests",
      "6789",
    ]);
    const config = JSON.parse(await readFile(output, "utf8"));
    assert.deepEqual(
      config.queues.consumers.map((consumer) => consumer.queue),
      ["wave16-config-queue"],
    );
    assert.equal(config.queues.consumers[0].dead_letter_queue, "wave16-config-dlq");
    assert.deepEqual(config.limits, { cpu_ms: 12_345, subrequests: 6_789 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wave 16 submitter persists progress when a no-retry publish fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-submit-"));
  const previous = {
    account: process.env.W16_ACCOUNT_ID,
    queue: process.env.W16_QUEUE_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
  };
  try {
    const manifest = await generateCorpus({
      out: directory,
      runId: "wave16-submit-test",
      productionVolume: 1,
      multiplier: 1,
      maxDecompressedBytes: 1_000_000,
      largeTargetBytes: 750_000,
      now: new Date("2027-03-04T05:06:07.000Z"),
    });
    process.env.W16_ACCOUNT_ID = "synthetic-account";
    process.env.W16_QUEUE_ID = "synthetic-queue";
    process.env.CLOUDFLARE_API_TOKEN = "synthetic-token";
    let calls = 0;
    await assert.rejects(
      submit(join(directory, "manifest.json"), {
        fetchImpl(_url, init) {
          calls += 1;
          assert.ok(init.signal instanceof AbortSignal);
          if (calls === 2) throw new Error("synthetic timeout");
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ success: true }),
          });
        },
      }),
      /synthetic timeout/u,
    );
    const progress = JSON.parse(
      await readFile(join(directory, "submission-progress.json"), "utf8"),
    );
    assert.equal(progress.runId, manifest.runId);
    assert.equal(progress.submittedCount, 1);
    assert.equal(progress.expectedCount, manifest.expectedQueuePublishes);
  } finally {
    restoreEnvironment("W16_ACCOUNT_ID", previous.account);
    restoreEnvironment("W16_QUEUE_ID", previous.queue);
    restoreEnvironment("CLOUDFLARE_API_TOKEN", previous.token);
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wave 16 submitter omits the duplicate publish when the manifest disables it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wave16-harness-submit-no-duplicate-"));
  const previous = {
    account: process.env.W16_ACCOUNT_ID,
    queue: process.env.W16_QUEUE_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
  };
  try {
    const manifest = await generateCorpus({
      out: directory,
      runId: "wave16-submit-no-duplicate-test",
      productionVolume: 1,
      multiplier: 1,
      normalCount: 0,
      largeCount: 3,
      includeDuplicateProbe: false,
      maxDecompressedBytes: 1_000_000,
      largeTargetBytes: 750_000,
    });
    process.env.W16_ACCOUNT_ID = "synthetic-account";
    process.env.W16_QUEUE_ID = "synthetic-queue";
    process.env.CLOUDFLARE_API_TOKEN = "synthetic-token";
    let calls = 0;
    await submit(join(directory, "manifest.json"), {
      fetchImpl() {
        calls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ success: true }),
        });
      },
    });
    assert.equal(calls, 3);
    const progress = JSON.parse(
      await readFile(join(directory, "submission-progress.json"), "utf8"),
    );
    assert.equal(progress.submittedCount, 3);
    assert.equal(progress.expectedCount, manifest.expectedQueuePublishes);
  } finally {
    restoreEnvironment("W16_ACCOUNT_ID", previous.account);
    restoreEnvironment("W16_QUEUE_ID", previous.queue);
    restoreEnvironment("CLOUDFLARE_API_TOKEN", previous.token);
    await rm(directory, { recursive: true, force: true });
  }
});

function restoreEnvironment(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
