/* global AbortSignal, URL, console, fetch, process, setTimeout */

import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const configRoot = path.join(repositoryRoot, "scripts", "dev", "config");
const stateDirectory = path.resolve(
  repositoryRoot,
  process.env.DX_STATE_DIRECTORY ?? path.join(".wrangler", "dx-state"),
);
const wranglerExecutable = path.join(
  repositoryRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "wrangler.cmd" : "wrangler",
);

const workers = [
  ["app", 8787, 9230],
  ["ingest", 8788, 9231],
  ["processor", 8789, 9232],
  ["public", 8790, 9233],
];

await mkdir(stateDirectory, { recursive: true });

const children = [];
let stopping = false;

async function waitForWorker(port, child, worker) {
  const deadline = Date.now() + 30_000;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${worker} Worker stopped before becoming ready.`);
    }

    try {
      await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(500),
      });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  throw new Error(`${worker} Worker did not become ready within 30 seconds.`);
}

function stopAll(exitCode) {
  if (stopping) {
    return;
  }

  stopping = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
  }
  process.exitCode = exitCode;
}

try {
  for (const [worker, port, inspectorPort] of workers) {
    const child = spawn(
      wranglerExecutable,
      [
        "dev",
        "--local",
        "--config",
        path.join(configRoot, `${worker}.jsonc`),
        "--port",
        String(port),
        "--inspector-port",
        String(inspectorPort),
        "--persist-to",
        stateDirectory,
      ],
      {
        cwd: repositoryRoot,
        stdio: "inherit",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );

    children.push(child);
    child.once("error", (error) => {
      console.error(`Unable to start ${worker}: ${error.message}`);
      stopAll(1);
    });
    child.once("exit", (code, signal) => {
      if (!stopping) {
        const reason = signal === null ? `exit ${code ?? 1}` : `signal ${signal}`;
        console.error(`${worker} Worker stopped unexpectedly (${reason}).`);
        stopAll(code ?? 1);
      }
    });

    await waitForWorker(port, child, worker);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  stopAll(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stopAll(0));
}
