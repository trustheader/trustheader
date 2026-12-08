/* global AbortSignal, console, fetch */

import { readFile } from "node:fs/promises";
import process from "node:process";
import {
  PROOF_CONTENT_TYPE,
  PROOF_HEADER,
  PROOF_PATH,
  runReleaseIngestProof,
} from "../../src/ingest/release-proof/protocol.ts";
import { exactPublicTarget } from "./verify-public-production-readiness.mjs";

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing release proof environment variable ${name}`);
  return value;
}

function binding(items, name, field) {
  const matches = items?.filter((item) => item.binding === name);
  if (matches?.length !== 1 || typeof matches[0][field] !== "string" || !matches[0][field]) {
    throw new Error(`Release proof cannot resolve binding ${name}`);
  }
  return matches[0][field];
}

async function main() {
  const [flag, path, extra] = process.argv.slice(2);
  if (flag !== "--config" || !path || extra !== undefined) {
    throw new Error("Usage: release-ingest-proof.mjs --config <resolved-production-config.json>");
  }
  let config;
  try {
    config = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("Could not read resolved configuration for synthetic ingest proof");
  }
  const origin = requiredEnv("PUBLIC_BASE_URL");
  if (origin !== new URL(origin).origin) throw new Error("Expected exact protected public origin");
  const target = exactPublicTarget(config, origin);
  const url = new URL(PROOF_PATH, target.url).href;
  const publicWorker = config.env.public;
  const processor = config.env.processor;
  const db = binding(publicWorker.d1_databases, "DB", "database_id");
  const queue = binding(publicWorker.queues?.producers, "INGEST_QUEUE", "queue");
  const archive = binding(publicWorker.r2_buckets, "ARCHIVE", "bucket_name");
  const deploymentRunId = `${requiredEnv("GITHUB_RUN_ID")}.${requiredEnv("GITHUB_RUN_ATTEMPT")}`;
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(db) ||
    db !== binding(processor?.d1_databases, "DB", "database_id") ||
    archive !== binding(processor?.r2_buckets, "ARCHIVE", "bucket_name") ||
    queue !== binding(processor?.queues?.producers, "INGEST_QUEUE", "queue") ||
    processor?.queues?.consumers?.filter((consumer) => consumer.queue === queue).length !== 1 ||
    publicWorker.vars?.OTLP_DEPLOYMENT_RUN_ID !== deploymentRunId ||
    processor.vars?.OTLP_DEPLOYMENT_RUN_ID !== deploymentRunId
  )
    throw new Error("Synthetic ingest bindings or deployment identities do not match");

  const account = requiredEnv("CLOUDFLARE_ACCOUNT_ID");
  if (!/^[a-f0-9]{32}$/u.test(account)) throw new Error("Invalid release cloud account identity");
  const token = requiredEnv("CLOUDFLARE_API_TOKEN");
  const signal = AbortSignal.timeout(185_000);
  await runReleaseIngestProof({
    deploymentRunId,
    releaseSha: requiredEnv("RELEASE_SHA"),
    transport: {
      async query(sql, params) {
        let payload;
        try {
          const response = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${db}/query`,
            {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ sql, params: params.map(String) }),
              redirect: "error",
              signal,
            },
          );
          if (response.ok) payload = await response.json();
          else await response.body?.cancel();
        } catch {
          // Neither the platform response nor transport errors are suitable for release logs.
        }
        const result = payload?.result?.[0];
        if (
          payload?.success !== true ||
          payload.result.length !== 1 ||
          result?.success !== true ||
          !Array.isArray(result.results)
        ) {
          throw new Error("Synthetic ingest proof database operation failed");
        }
        return result.results;
      },
      async submit(body, permit) {
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: {
              "content-type": PROOF_CONTENT_TYPE,
              "content-length": String(body.byteLength),
              [PROOF_HEADER]: permit,
            },
            body,
            redirect: "error",
            signal,
          });
          await response.body?.cancel();
          return response.status;
        } catch {
          throw new Error("Synthetic ingest proof POST failed");
        }
      },
    },
  });
  console.log("Synthetic public TLS report was archived, processed and confirmed");
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Synthetic ingest proof failed");
  process.exitCode = 1;
}
