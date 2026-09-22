#!/usr/bin/env node
/* global console */

import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const APP_SECRET = "ACCESS_ADMIN_IDENTITIES";
const MCP_SECRET = "MCP_AUTH_TOKEN";

function fail(message) {
  throw new Error(message);
}

function validateRunnerTempOutput(output, runnerTemp, label) {
  const absoluteRunnerTemp = path.resolve(runnerTemp);
  const absoluteOutput = path.resolve(output);
  if (path.dirname(absoluteOutput) !== absoluteRunnerTemp) {
    fail(`${label} must be a direct child of RUNNER_TEMP`);
  }
  return absoluteOutput;
}

/** Write the two upload-only secret files without logging either value. */
export async function writeProductionSecretFiles({
  adminIdentities,
  appOutput,
  mcpAuthToken,
  mcpOutput,
  runnerTemp,
}) {
  if (typeof runnerTemp !== "string" || !path.isAbsolute(runnerTemp)) {
    fail("RUNNER_TEMP must be an absolute path");
  }
  const appPath = validateRunnerTempOutput(appOutput, runnerTemp, "app secret file");
  const mcpPath = validateRunnerTempOutput(mcpOutput, runnerTemp, "MCP secret file");
  if (appPath === mcpPath) fail("app and MCP secret files must be separate");

  const identities =
    typeof adminIdentities === "string"
      ? adminIdentities
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean)
      : [];
  if (identities.length !== 2 || new Set(identities).size !== 2) {
    fail("production administrator source must contain exactly two distinct identities");
  }
  if (
    typeof mcpAuthToken !== "string" ||
    mcpAuthToken.length < 43 ||
    mcpAuthToken.length > 4096 ||
    /[\s\p{Cc}]/u.test(mcpAuthToken) ||
    new Set(mcpAuthToken).size < 16
  ) {
    fail("PRODUCTION_MCP_AUTH_TOKEN must be a stable high-entropy token");
  }

  await mkdir(runnerTemp, { recursive: true, mode: 0o700 });
  try {
    await writeFile(appPath, `${JSON.stringify({ [APP_SECRET]: identities.join(",") })}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await writeFile(mcpPath, `${JSON.stringify({ [MCP_SECRET]: mcpAuthToken })}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    await Promise.all([rm(appPath, { force: true }), rm(mcpPath, { force: true })]);
    throw error;
  }
}

function parseArguments(argumentsList) {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 2) {
    const argument = argumentsList[index];
    const value = argumentsList[index + 1];
    if (
      !["--app-output", "--mcp-output"].includes(argument) ||
      value === undefined ||
      value.startsWith("--")
    ) {
      fail("--app-output and --mcp-output are required");
    }
    const key = argument.slice(2).replaceAll("-", "_");
    if (options[key] !== undefined) fail(`${argument} must be declared exactly once`);
    options[key] = value;
  }
  if (options.app_output === undefined || options.mcp_output === undefined) {
    fail("--app-output and --mcp-output are required");
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  await writeProductionSecretFiles({
    adminIdentities: process.env.PRODUCTION_ACCESS_ADMIN_IDENTITIES,
    appOutput: path.resolve(options.app_output),
    mcpAuthToken: process.env.PRODUCTION_MCP_AUTH_TOKEN,
    mcpOutput: path.resolve(options.mcp_output),
    runnerTemp: process.env.RUNNER_TEMP,
  });
  console.log("Production upload secret files prepared.");
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
