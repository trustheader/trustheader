import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const PRODUCTION_WRANGLER_COMMAND =
  /\b(?:npx\s+)?wrangler\s+(?:deploy\b|triggers\s+deploy\b|versions\s+(?:upload|deploy)\b|d1\s+migrations\s+apply\b)/u;
const FLAG_OCCURRENCE = (flag) => new RegExp(`(?:^|\\s)${flag}(?=\\s|=|$)`, "gu");
const FLAG_VALUE = (flag) => new RegExp(`(?:^|\\s)${flag}\\s+(?:"([^"]*)"|'([^']*)'|(\\S+))`, "gu");
const SAFE_CWD_VALUES = new Set(["/tmp", "$RUNNER_TEMP", "${RUNNER_TEMP}"]);
const SAFE_CONFIG_VARIABLES = new Set([
  "$repo_root/wrangler.jsonc",
  "${repo_root}/wrangler.jsonc",
  "$RUNNER_TEMP/wrangler.resolved.json",
  "${RUNNER_TEMP}/wrangler.resolved.json",
  "$RUNNER_TEMP/wrangler.migrate.resolved.json",
  "${RUNNER_TEMP}/wrangler.migrate.resolved.json",
  "$RUNNER_TEMP/wrangler.dry-run.resolved.json",
  "${RUNNER_TEMP}/wrangler.dry-run.resolved.json",
  "$RUNNER_TEMP/wrangler.triggers.json",
  "${RUNNER_TEMP}/wrangler.triggers.json",
]);
const SAFE_CONFIG_BASENAMES = new Set([
  "wrangler.jsonc",
  "wrangler.resolved.json",
  "wrangler.migrate.resolved.json",
  "wrangler.dry-run.resolved.json",
  "wrangler.triggers.json",
]);

function flagValues(command, flag) {
  const occurrences = [...command.matchAll(FLAG_OCCURRENCE(flag))];
  const values = [...command.matchAll(FLAG_VALUE(flag))].map(
    (match) => match[1] ?? match[2] ?? match[3],
  );
  return { count: occurrences.length, values };
}

function isExplicitAbsoluteConfig(value) {
  if (SAFE_CONFIG_VARIABLES.has(value)) return true;
  if (!value.startsWith("/") || value.includes("\0")) return false;
  if (path.posix.normalize(value) !== value) return false;
  if (value.split("/").includes(".wrangler")) return false;
  return SAFE_CONFIG_BASENAMES.has(path.posix.basename(value));
}

function messagePrefix(label) {
  return label === undefined ? "Production deploy policy" : `Production deploy policy (${label})`;
}

/**
 * Validate one production Wrangler invocation without executing it.
 *
 * `/tmp` is the required local neutral working directory. GitHub Actions uses
 * its guaranteed absolute runner scratch directory instead; the resolved
 * configuration is written there before the deployment job starts.
 */
export function validateProductionDeployCommand(command, label) {
  if (typeof command !== "string" || !PRODUCTION_WRANGLER_COMMAND.test(command)) return [];

  const prefix = messagePrefix(label);
  const failures = [];
  const cwd = flagValues(command, "--cwd");
  if (cwd.count !== 1 || cwd.values.length !== 1) {
    failures.push(`${prefix}: invocation must declare exactly one --cwd value.`);
  } else if (!SAFE_CWD_VALUES.has(cwd.values[0])) {
    failures.push(
      `${prefix}: --cwd must be /tmp or the CI scratch variable $RUNNER_TEMP, not ${JSON.stringify(cwd.values[0])}.`,
    );
  }

  const config = flagValues(command, "--config");
  if (config.count !== 1 || config.values.length !== 1) {
    failures.push(`${prefix}: invocation must declare exactly one --config value.`);
  } else if (!isExplicitAbsoluteConfig(config.values[0])) {
    failures.push(
      `${prefix}: --config must be an explicit absolute repository or resolved configuration path, not ${JSON.stringify(config.values[0])}.`,
    );
  }

  return failures;
}

function productionCommandsFromWorkflow(source, fileName) {
  return source
    .split(/\r?\n/u)
    .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("#"))
    .filter(({ line }) => PRODUCTION_WRANGLER_COMMAND.test(line))
    .map(({ line, lineNumber }) => ({
      command: line,
      label: `${fileName}:${lineNumber}`,
    }));
}

async function filesBelow(directory) {
  try {
    await stat(directory);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return [];
    throw error;
  }

  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await filesBelow(candidate)));
    else if (entry.isFile() && /\.ya?ml$/u.test(entry.name)) result.push(candidate);
  }
  return result;
}

/**
 * Validate the checked-in package and workflow commands that can deploy or
 * mutate production. Local-only Wrangler commands are intentionally outside
 * this policy; they do not have production credentials or a production target.
 */
export async function validateProductionDeployInvocations(root) {
  const failures = [];
  const packagePath = path.join(root, "package.json");
  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(packagePath, "utf8"));
  } catch (error) {
    failures.push(`Production deploy policy: unable to read package.json: ${error.message}`);
  }

  const scripts = packageJson?.scripts;
  const deployScript = scripts?.["deploy:dry-run"];
  if (typeof deployScript !== "string") {
    failures.push("Production deploy policy: package.json must define scripts.deploy:dry-run.");
  } else {
    if (!PRODUCTION_WRANGLER_COMMAND.test(deployScript)) {
      failures.push(
        "Production deploy policy: package.json scripts.deploy:dry-run must invoke a production Wrangler command.",
      );
    } else {
      failures.push(
        ...validateProductionDeployCommand(deployScript, "package.json scripts.deploy:dry-run"),
      );
    }
  }

  const workflowRoot = path.join(root, ".github/workflows");
  const workflowPaths = await filesBelow(workflowRoot);
  let workflowInvocationCount = 0;
  for (const workflowPath of workflowPaths) {
    const relativePath = path.relative(root, workflowPath);
    const source = await readFile(workflowPath, "utf8");
    for (const { command, label } of productionCommandsFromWorkflow(source, relativePath)) {
      workflowInvocationCount += 1;
      failures.push(...validateProductionDeployCommand(command, label));
    }
  }
  if (workflowInvocationCount === 0) {
    failures.push(
      "Production deploy policy: no production Wrangler invocation found under .github/workflows/.",
    );
  }

  return failures;
}
