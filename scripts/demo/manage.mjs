/* global URL, console, process */

import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const configPath = path.join(repositoryRoot, "scripts", "dev", "config", "processor.jsonc");
const stateDirectory = path.join(repositoryRoot, ".wrangler", "dx-state");
const wranglerExecutable = path.join(
  repositoryRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "wrangler.cmd" : "wrangler",
);

export function parseDemoArguments(args) {
  const [action, ...options] = args;
  if (action !== "seed" && action !== "teardown") {
    throw new Error(
      "Usage: node scripts/demo/manage.mjs <seed|teardown> [--remote --confirm-demo-tenant=demo]",
    );
  }
  const allowed = new Set(["--remote", "--confirm-demo-tenant=demo"]);
  const unknown = options.find((option) => !allowed.has(option));
  if (unknown !== undefined) throw new Error(`Unknown demo option: ${unknown}`);
  const remote = options.includes("--remote");
  if (remote && !options.includes("--confirm-demo-tenant=demo")) {
    throw new Error("Remote demo operations require --confirm-demo-tenant=demo");
  }
  if (!remote && options.includes("--confirm-demo-tenant=demo")) {
    throw new Error("--confirm-demo-tenant=demo is only valid with --remote");
  }
  return Object.freeze({ action, remote });
}

export async function runDemoCommand(parsed) {
  await mkdir(stateDirectory, { recursive: true });
  const target = parsed.remote
    ? ["--config", configPath, "--remote"]
    : ["--config", configPath, "--local", "--persist-to", stateDirectory];
  if (parsed.action === "seed" && !parsed.remote) {
    await runWrangler([...target, "d1", "migrations", "apply", "DB"]);
  }
  const sqlPath = path.join(repositoryRoot, "scripts", "demo", `${parsed.action}.sql`);
  await runWrangler([...target, "d1", "execute", "DB", "--file", sqlPath, "--yes"]);
}

function runWrangler(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(wranglerExecutable, args, {
      cwd: repositoryRoot,
      stdio: "inherit",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`Wrangler stopped with ${signal}.`));
      else if (code !== 0) reject(new Error(`Wrangler exited with ${code ?? 1}.`));
      else resolve();
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runDemoCommand(parseDemoArguments(process.argv.slice(2)))
    .then(() => console.log("Demo dataset operation completed."))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
