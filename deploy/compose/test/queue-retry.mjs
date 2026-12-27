// Exercises workerd's bundled QueueShard retries and dead-letter queue routing inside the built
// Compose image, using the same queuesServices() configuration as production serve mode.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { capnpText, queuesServices } from "../config.mjs";

const PROBE_WORKER = `
const primaryAttempts = [];
const deadLettered = [];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return Response.json({ status: "up" });
    }
    if (url.pathname === "/enqueue" && request.method === "POST") {
      const payload = await request.json();
      await env.INGEST_QUEUE.send(payload);
      return Response.json({ status: "enqueued" }, { status: 202 });
    }
    if (url.pathname === "/status") {
      return Response.json({ primaryAttempts, deadLettered });
    }
    return new Response("not found", { status: 404 });
  },
  async queue(batch) {
    for (const message of batch.messages) {
      if (batch.queue === "prd-trustheader-ingest") {
        primaryAttempts.push({ attempts: message.attempts, body: message.body });
        message.retry({ delaySeconds: 0 });
      } else if (batch.queue === "prd-trustheader-ingest-dlq") {
        deadLettered.push({ attempts: message.attempts, body: message.body });
        message.ack();
      } else {
        message.ack();
      }
    }
  },
};
`;

function renderProbeConfig() {
  const consumers = {
    "prd-trustheader-ingest": {
      consumer: "probe",
      maxRetries: 2,
      retryDelay: 0,
      maxBatchTimeout: 1,
      deadLetterQueue: "prd-trustheader-ingest-dlq",
    },
    "prd-trustheader-ingest-dlq": {
      consumer: "probe",
      maxRetries: 1,
      retryDelay: 0,
      maxBatchTimeout: 1,
    },
  };
  const queueBinding = `(name = "INGEST_QUEUE", queue = (name = "queues", props = (json = ${capnpText(JSON.stringify({ queue: "prd-trustheader-ingest" }))})))`;
  const services = [
    `(name = "probe", worker = (modules = [(name = "probe.js", esModule = embed "probe.js")], compatibilityDate = "2026-01-01", bindings = [${queueBinding}]))`,
    ...queuesServices(consumers, "/tmp/probe-data", "probe"),
  ];
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [${services.join(",\n      ")}],
  sockets = [(name = "probe", address = "*:8790", http = (), service = "probe")]
);
`;
}

export async function verifyQueueRetriesAndDeadLettering({
  image,
  workDirectory,
  port = 18790,
  check = (label) => console.log(`ok - ${label}`),
}) {
  const probeDirectory = path.join(workDirectory, "queue-retry");
  const dataDirectory = path.join(probeDirectory, "data", "queues");
  mkdirSync(dataDirectory, { recursive: true });
  writeFileSync(path.join(probeDirectory, "probe.js"), PROBE_WORKER);
  writeFileSync(path.join(probeDirectory, "queue-retry.capnp"), renderProbeConfig());

  const containerName = `trustheader-queue-retry-${randomBytes(4).toString("hex")}`;
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--name",
      containerName,
      "-p",
      `127.0.0.1:${port}:8790`,
      "-v",
      `${probeDirectory}:/probe:ro`,
      "--entrypoint",
      "sh",
      image,
      "-c",
      "mkdir -p /tmp/probe-data/queues && exec workerd serve --experimental /probe/queue-retry.capnp",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const response = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {
        // Container is still starting.
      }
      await sleep(250);
    }
    assert.ok(healthy, `queue-retry probe did not start: ${stderr}`);

    const probeId = `queue-retry-${randomBytes(6).toString("hex")}`;
    const enqueue = await fetch(`${baseUrl}/enqueue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ probeId }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(enqueue.status, 202, "enqueue failed");

    let status = { primaryAttempts: [], deadLettered: [] };
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const response = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 200);
      status = await response.json();
      if (status.deadLettered.length > 0) break;
      await sleep(500);
    }

    // Confirm no spurious retry occurs after the message reaches the dead-letter queue.
    await sleep(1_500);
    const settled = await (
      await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(5_000) })
    ).json();

    assert.deepEqual(
      settled.primaryAttempts.map((entry) => entry.attempts),
      [1, 2, 3],
      `expected 3 primary attempts (initial + 2 retries), got ${JSON.stringify(settled)}`,
    );
    assert.ok(
      settled.primaryAttempts.every((entry) => entry.body?.probeId === probeId),
      "every primary attempt carried the enqueued payload",
    );
    assert.equal(
      settled.deadLettered.length,
      1,
      `expected 1 dead-letter delivery, got ${JSON.stringify(settled)}`,
    );
    assert.deepEqual(settled.deadLettered[0].body, { probeId });
    check("workerd queue retries up to maxRetries and dead-letters the message");
  } finally {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore", timeout: 15_000 });
    } catch {
      // Container already exited.
    }
    child.kill("SIGKILL");
  }
}
