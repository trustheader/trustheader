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
  "$RUNNER_TEMP/wrangler.production.json",
  "${RUNNER_TEMP}/wrangler.production.json",
  "$RUNNER_TEMP/wrangler.bootstrap.json",
  "${RUNNER_TEMP}/wrangler.bootstrap.json",
]);
const SAFE_CONFIG_BASENAMES = new Set([
  "wrangler.jsonc",
  "wrangler.resolved.json",
  "wrangler.migrate.resolved.json",
  "wrangler.dry-run.resolved.json",
  "wrangler.production.json",
  "wrangler.bootstrap.json",
]);
const RELEASE_WORKFLOW = ".github/workflows/release.yml";
const EXPLICIT_PRODUCTION_TARGET =
  /(?:DEPLOYMENT_ENVIRONMENT\s*[:=]\s*["']?production\b|--deployment-environment(?:\s+|=)["']?production\b|wrangler\.(?:production|bootstrap)\.json\b|\bprd-trustheader\b|\bPRODUCTION_[A-Z0-9_]+\b)/u;
const RELEASE_CREDENTIAL_BOUNDARY =
  /(?:environment\s*:\s*release\b|(?:secrets|vars)\.PRODUCTION_[A-Z0-9_]+)/u;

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

function hostedMutationLines(source) {
  const lines = source.split(/\r?\n/u);
  const mutations = [];
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const deploy = /\b(?:npx\s+)?wrangler\s+deploy\b/u.test(line) && !/--dry-run\b/u.test(line);
    const versions = /\b(?:npx\s+)?wrangler\s+versions\s+(?:upload|deploy)\b/u.test(line);
    const triggers = /\b(?:npx\s+)?wrangler\s+triggers\s+deploy\b/u.test(line);
    const remoteMigration =
      /\b(?:npx\s+)?wrangler\s+d1\s+migrations\s+apply\b/u.test(line) &&
      /--remote\b/u.test(line) &&
      !/--local\b/u.test(line);
    const resourceMutation =
      /\b(?:npx\s+)?wrangler\s+(?:d1\s+(?:create|delete)|r2\s+(?:bucket|object)\s+(?:create|delete|put)|kv\s+namespace\s+(?:create|delete)|queues\s+(?:create|delete|consumer\s+(?:add|remove))|secret\s+(?:put|bulk|delete))\b/u.test(
        line,
      );
    if (deploy || versions || triggers || remoteMigration || resourceMutation) {
      mutations.push(index + 1);
    }
  }
  if (
    /api\.cloudflare\.com/u.test(source) &&
    /\bcurl\b[\s\S]{0,500}(?:-X|--request)\s+(?:POST|PUT|PATCH|DELETE)\b/u.test(source)
  ) {
    mutations.push("Cloudflare API");
  }
  return mutations;
}

/** Reject a hosted production mutation or production credential boundary outside release.yml. */
export function validateProductionMutationSurface(relativePath, source) {
  if (relativePath === RELEASE_WORKFLOW) return [];
  const failures = [];
  if (RELEASE_CREDENTIAL_BOUNDARY.test(source)) {
    failures.push(
      `Production deploy policy (${relativePath}): production credentials belong only to ${RELEASE_WORKFLOW}.`,
    );
  }
  const mutations = hostedMutationLines(source);
  if (EXPLICIT_PRODUCTION_TARGET.test(source) && mutations.length > 0) {
    failures.push(
      `Production deploy policy (${relativePath}): hosted production mutation is permitted only in ${RELEASE_WORKFLOW}.`,
    );
  }
  return failures;
}

function requireSource(source, expression, label, failures) {
  if (!expression.test(source)) {
    failures.push(`Production deploy policy (release workflow): missing ${label}.`);
  }
}

function workflowJobSource(source, jobName) {
  const lines = source.split(/\r?\n/u);
  const jobsLine = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
  if (jobsLine < 0) return "";
  const escapedName = jobName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const jobExpression = new RegExp(`^ {2}${escapedName}:\\s*$`, "u");
  const start = lines.findIndex((line, index) => index > jobsLine && jobExpression.test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/u.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function workflowJobSteps(job) {
  const lines = job.split(/\r?\n/u);
  const stepsLine = lines.findIndex((line) => /^ {4}steps:\s*$/u.test(line));
  if (stepsLine < 0) return [];
  const steps = [];
  for (let index = stepsLine + 1; index < lines.length; index += 1) {
    if (!/^ {6}-\s/u.test(lines[index])) continue;
    const block = [lines[index]];
    for (index += 1; index < lines.length; index += 1) {
      if (/^ {6}-\s/u.test(lines[index])) {
        index -= 1;
        break;
      }
      if (lines[index].trim().length > 0 && !/^ {8,}/u.test(lines[index])) {
        index -= 1;
        break;
      }
      block.push(lines[index]);
    }
    const source = block.join("\n");
    const activeSource = block.filter((line) => !/^\s*#/u.test(line)).join("\n");
    const name = /^ {6}-\s+name:\s*(.+)$/mu.exec(source)?.[1]?.trim();
    steps.push({ activeSource, name, source });
  }
  return steps;
}

function runBlocks(source) {
  const lines = source.split(/\r?\n/u);
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/u.exec(lines[index]);
    if (match === null) continue;
    const indentation = match[1].length;
    const content = [match[2]];
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim().length === 0) {
        content.push(line);
        continue;
      }
      const nextIndentation = /^\s*/u.exec(line)?.[0].length ?? 0;
      if (nextIndentation <= indentation) {
        index -= 1;
        break;
      }
      content.push(line);
    }
    blocks.push(content.join("\n"));
  }
  return blocks;
}

function validateScriptApiConflictPaths(job) {
  const failures = [];
  const paths = new Map();
  for (const block of runBlocks(job)) {
    const lines = block.split("\n").filter((line) => !/^\s*#/u.test(line));
    const captures = [];
    for (const [index, line] of lines.entries()) {
      const match = /^(\s*)(\w+)="\$\((npx\s+wrangler\s+versions\s+upload\s+.+)\)"\s*$/u.exec(line);
      if (!match || !/\s--strict\b/u.test(match[3])) continue;
      const exitVariable = `${match[2].replace(/_output$/u, "")}_exit`;
      // Bootstrap retries are captures too, but have no separate exit capture.
      if (lines[index + 1]?.trim() !== `${exitVariable}=$?`) continue;
      captures.push({ index, output: match[2], command: match[3], exitVariable });
    }
    for (const [position, capture] of captures.entries()) {
      const environment = flagValues(capture.command, "--env").values[0];
      const scope = lines.slice(capture.index + 2, captures[position + 1]?.index ?? lines.length);
      const candidates = paths.get(environment) ?? [];
      candidates.push({ ...capture, scope });
      paths.set(environment, candidates);
    }
  }

  for (const [target, label] of [
    ["$worker_env", "ordinary"],
    ["app", "app"],
    ["mcp", "mcp"],
  ]) {
    const prefix = `Production deploy policy (release workflow, ${label} upload)`;
    const candidates = paths.get(target) ?? [];
    const missing = () =>
      failures.push(
        `${prefix}: this path must recognize the script-API conflict and retry without --strict.`,
      );
    if (candidates.length !== 1) {
      missing();
      continue;
    }
    const { output, command, exitVariable, scope } = candidates[0];
    const guardIndex = scope.findIndex((line) => line.includes("last updated via the script API"));
    if (guardIndex < 0) {
      missing();
      continue;
    }
    const guard = scope[guardIndex];
    const expected = `if [[ "$${output}" == *'last updated via the script API'* && "$${output}" == *'Aborting the upload operation because of conflicts'* ]]; then`;
    if (
      guard.trim() !== expected ||
      !scope
        .slice(0, guardIndex)
        .some((line) => line.trim() === `if [[ $${exitVariable} -ne 0 ]]; then`)
    ) {
      failures.push(
        `${prefix}: the script-API override must match both messages on this output, so it cannot swallow an unrelated strict conflict.`,
      );
      continue;
    }
    const indentation = /^\s*/u.exec(guard)[0].length;
    const arm = [];
    for (const line of scope.slice(guardIndex + 1)) {
      if (line.trim() && /^\s*/u.exec(line)[0].length <= indentation) break;
      arm.push(line.trim());
    }
    const retryCommand = command.replace(/\s--strict\b/u, "").replace(/\s+2>&1$/u, "");
    if (!arm.includes(`${output}="$(${retryCommand})"`)) missing();
  }
  return failures;
}

/** Validate the static authority and secret-handling boundary of release.yml. */
export function validateProductionWorkflowSource(source) {
  const failures = [];
  requireSource(source, /\bworkflow_run\s*:/u, "workflow_run CI trigger", failures);
  requireSource(
    source,
    /\bworkflows\s*:\s*(?:\[\s*["']?CI["']?\s*\]|[\s\S]*?-\s*["']?CI["']?)/u,
    "CI workflow_run source",
    failures,
  );
  requireSource(
    source,
    /\btypes\s*:\s*(?:\[\s*completed\s*\]|[\s\S]*?-\s*completed\b)/u,
    "completed workflow_run type",
    failures,
  );
  const jobsBoundary = source.indexOf("\njobs:");
  if (jobsBoundary >= 0 && /\nconcurrency\s*:/u.test(source.slice(0, jobsBoundary))) {
    failures.push(
      "Production deploy policy (release workflow): top-level concurrency can discard an exact-SHA authority event.",
    );
  }
  if (/\bcontinue-on-error\s*:/u.test(source)) {
    failures.push(
      "Production deploy policy (release workflow): release authority steps must not use continue-on-error.",
    );
  }
  if (/\bworkflow_dispatch\s*:/u.test(source)) {
    failures.push(
      "Production deploy policy (release workflow): workflow_dispatch bypasses workflow_run authority.",
    );
  }
  const immutableJob = workflowJobSource(source, "immutable-release");
  if (immutableJob.length === 0) {
    failures.push("Production deploy policy (release workflow): missing immutable-release job.");
  } else {
    requireSource(
      immutableJob,
      /github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository\b/u,
      "same-repository workflow_run guard",
      failures,
    );
    requireSource(
      immutableJob,
      /concurrency\s*:[\s\S]*?group\s*:\s*immutable-release-\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}[\s\S]*?queue\s*:\s*max\b/u,
      "queued per-SHA immutable-release concurrency",
      failures,
    );
    requireSource(
      immutableJob,
      /release_authorized\s*:\s*\$\{\{\s*steps\.release\.outputs\.release_authorized\s*\}\}/u,
      "release_authorized immutable-release output",
      failures,
    );
    requireSource(immutableJob, /tag_name\s*:/u, "released tag job output", failures);
    requireSource(immutableJob, /\bsha\s*:/u, "released SHA job output", failures);
    const steps = workflowJobSteps(immutableJob);
    const checkout = steps.findIndex(
      (step) =>
        /uses:\s*actions\/checkout@/u.test(step.activeSource) &&
        /ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}/u.test(step.activeSource),
    );
    const creation = steps.findIndex((step) =>
      /run:\s*node\s+scripts\/ci\/create-immutable-release\.mjs\b/u.test(step.activeSource),
    );
    const inventory = steps.findIndex(
      (step) => step.name === "Append migration inventory to the GitHub Release",
    );
    if (checkout < 0) {
      failures.push(
        "Production deploy policy (release workflow): immutable-release must check out workflow_run.head_sha.",
      );
    }
    if (creation < 0) {
      failures.push(
        "Production deploy policy (release workflow): immutable-release must run create-immutable-release.mjs.",
      );
    }
    if (inventory < 0) {
      failures.push(
        "Production deploy policy (release workflow): immutable-release must append the migration inventory.",
      );
    }
    if (
      checkout >= 0 &&
      creation >= 0 &&
      inventory >= 0 &&
      !(checkout < creation && creation < inventory)
    ) {
      failures.push(
        "Production deploy policy (release workflow): exact-SHA checkout and release readback must precede migration inventory.",
      );
    }
    if (/googleapis\/release-please-action@/u.test(immutableJob)) {
      failures.push(
        "Production deploy policy (release workflow): release-please must not create the immutable release.",
      );
    }
  }

  const maintenanceJob = workflowJobSource(source, "release-please");
  const maintenanceSteps = workflowJobSteps(maintenanceJob);
  const releasePleaseSteps = maintenanceSteps.filter((step) =>
    /uses:\s*googleapis\/release-please-action@/u.test(step.activeSource),
  );
  if (releasePleaseSteps.length !== 1) {
    failures.push(
      "Production deploy policy (release workflow): release-please maintenance must contain exactly one release-please action step.",
    );
  } else {
    const releasePleaseStep = releasePleaseSteps[0].activeSource;
    requireSource(
      releasePleaseStep,
      /^ {10}skip-github-release:\s*true\s*$/mu,
      "literal skip-github-release action input",
      failures,
    );
    requireSource(
      releasePleaseStep,
      /^ {10}config-file:\s*release-please-config\.json\s*$/mu,
      "exact release-please config action input",
      failures,
    );
    requireSource(
      releasePleaseStep,
      /^ {10}manifest-file:\s*\.release-please-manifest\.json\s*$/mu,
      "exact release-please manifest action input",
      failures,
    );
  }

  const job = workflowJobSource(source, "production-deploy");
  if (job.length === 0) {
    failures.push("Production deploy policy (release workflow): missing production-deploy job.");
    return failures;
  }
  const outsideProductionJob = source.replace(job, "");
  if (hostedMutationLines(outsideProductionJob).length > 0) {
    failures.push(
      "Production deploy policy (release workflow): every hosted mutation must remain inside the gated production-deploy job.",
    );
  }
  requireSource(
    job,
    /needs\s*:\s*immutable-release\b/u,
    "immutable-release production dependency",
    failures,
  );
  requireSource(
    job,
    /if\s*:\s*[^\n]*needs\.immutable-release\.outputs\.release_authorized\s*==\s*["']true["']/u,
    "release_authorized production-job gate",
    failures,
  );
  requireSource(
    job,
    /concurrency\s*:[\s\S]*?group\s*:\s*dmarc-reporties-production-deploy\b[\s\S]*?queue\s*:\s*max\b/u,
    "queued production deployment concurrency",
    failures,
  );
  requireSource(job, /environment\s*:\s*release\b/u, "release GitHub environment", failures);
  requireSource(
    job,
    /DEPLOYMENT_ENVIRONMENT\s*:\s*production\b/u,
    "production deployment target",
    failures,
  );
  requireSource(
    job,
    /node\s+scripts\/ci\/verify-production-authority\.mjs\b/u,
    "verify-production-authority exact-SHA gate",
    failures,
  );
  requireSource(
    job,
    /--ci-success-conclusion\b/u,
    "ci-success job conclusion verification",
    failures,
  );
  requireSource(
    job,
    /node\s+scripts\/ci\/rehearse-migrations\.mjs\b/u,
    "pre-migration production snapshot rehearsal",
    failures,
  );
  requireSource(
    job,
    /node\s+scripts\/ci\/prepare-production-config\.mjs\b/u,
    "prepare-production-config fail-closed gate",
    failures,
  );
  requireSource(
    job,
    /node\s+scripts\/ci\/write-production-secret-files\.mjs\b/u,
    "write-production-secret-files upload boundary",
    failures,
  );
  requireSource(
    job,
    /wrangler\s+versions\s+upload[^\n]*--strict\b[^\n]*--env\s+app\b[^\n]*--secrets-file\s+["']?\$RUNNER_TEMP\/app-secrets\.json["']?/u,
    "strict upload with the app secret file",
    failures,
  );
  requireSource(
    job,
    /wrangler\s+versions\s+upload[^\n]*--strict\b[^\n]*--env\s+mcp\b[^\n]*--secrets-file\s+["']?\$RUNNER_TEMP\/mcp-secrets\.json["']?/u,
    "strict upload with the MCP secret file",
    failures,
  );
  // A binding written straight through the script API marks the Worker as
  // last-updated-out-of-band, and `versions upload --strict` then refuses it,
  // stranding a release after migrations have already applied. The release is
  // the authority over out-of-band edits, so each strict upload retries without
  // --strict for that one message and no other conflict.
  failures.push(...validateScriptApiConflictPaths(job));

  const missingWorkerMessage =
    "You cannot upload a new version of a Worker that does not yet exist.";
  const structuredMissingWorkerGuards = job
    .split("\n")
    .filter((line) => line.includes("[code: 10211]"));
  if (structuredMissingWorkerGuards.some((line) => !line.includes(missingWorkerMessage))) {
    failures.push(
      "Production deploy policy (release workflow): every bootstrap branch must recognize the text-only missing-Worker upload error.",
    );
  }
  const secretLifecycle = runBlocks(job).find(
    (block) =>
      /node\s+scripts\/ci\/write-production-secret-files\.mjs\b/u.test(block) &&
      /wrangler\s+versions\s+upload[^\n]*--env\s+app\b[^\n]*--secrets-file\s+["']?\$RUNNER_TEMP\/app-secrets\.json["']?/u.test(
        block,
      ) &&
      /wrangler\s+versions\s+upload[^\n]*--env\s+mcp\b[^\n]*--secrets-file\s+["']?\$RUNNER_TEMP\/mcp-secrets\.json["']?/u.test(
        block,
      ) &&
      /\btrap\s+[^\n]*\bEXIT\b/u.test(block),
  );
  if (secretLifecycle === undefined) {
    failures.push(
      "Production deploy policy (release workflow): secret-file creation, both uploads and the EXIT cleanup trap must share one run lifecycle.",
    );
  }
  requireSource(
    job,
    /node\s+scripts\/ci\/verify-deployed-triggers\.mjs\b/u,
    "deployed route and trigger readback",
    failures,
  );
  requireSource(job, /final-production-deployment-status/u, "final deployment status", failures);
  const productionSteps = workflowJobSteps(job);
  const restoreBoundary = productionSteps.findIndex(
    (step) => step.name === "Record and prove a restorable pre-migration database boundary",
  );
  const migrationRehearsal = productionSteps.findIndex(
    (step) =>
      step.name ===
      "Rehearse pending migrations against a disposable copy of the production snapshot",
  );
  const deployedOriginWait = productionSteps.findIndex(
    (step) => step.name === "Wait for the deployed origin to serve this released build",
  );
  const finalStatus = productionSteps.findIndex(
    (step) =>
      step.name === "Publish final-production-deployment-status only after every gate passes",
  );
  if (
    restoreBoundary < 0 ||
    migrationRehearsal < 0 ||
    deployedOriginWait < 0 ||
    finalStatus < 0 ||
    restoreBoundary >= migrationRehearsal ||
    migrationRehearsal >= finalStatus ||
    deployedOriginWait >= finalStatus
  ) {
    failures.push(
      "Production deploy policy (release workflow): the restorable migration boundary, pre-migration rehearsal and deployed-origin readiness must precede final deployment status.",
    );
  }
  if (hostedMutationLines(job).length === 0) {
    failures.push(
      "Production deploy policy (release workflow): no hosted production mutation found.",
    );
  }
  return failures;
}

export function validateReleasePleaseConfig(config) {
  if (
    config === null ||
    typeof config !== "object" ||
    Array.isArray(config) ||
    config["skip-github-release"] !== true
  ) {
    return ["Production deploy policy (release-please config): skip-github-release must be true."];
  }
  return [];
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

async function executableFilesBelow(directory) {
  try {
    await stat(directory);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return [];
    throw error;
  }

  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await executableFilesBelow(candidate)));
    else if (entry.isFile() && /\.(?:[cm]?js|ts|sh|ya?ml)$/u.test(entry.name)) {
      result.push(candidate);
    }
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
    failures.push(...validateProductionMutationSurface(relativePath, source));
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

  const releasePath = path.join(root, RELEASE_WORKFLOW);
  try {
    const releaseSource = await readFile(releasePath, "utf8");
    if (
      EXPLICIT_PRODUCTION_TARGET.test(releaseSource) ||
      hostedMutationLines(releaseSource).length > 0
    ) {
      failures.push(...validateProductionWorkflowSource(releaseSource));
    }
  } catch (error) {
    failures.push(`Production deploy policy: unable to read ${RELEASE_WORKFLOW}: ${error.message}`);
  }

  try {
    const releasePleaseConfig = JSON.parse(
      await readFile(path.join(root, "release-please-config.json"), "utf8"),
    );
    failures.push(...validateReleasePleaseConfig(releasePleaseConfig));
  } catch (error) {
    failures.push(
      `Production deploy policy: unable to read release-please-config.json: ${error.message}`,
    );
  }

  for (const relativePath of ["package.json", "justfile"]) {
    try {
      failures.push(
        ...validateProductionMutationSurface(
          relativePath,
          await readFile(path.join(root, relativePath), "utf8"),
        ),
      );
    } catch (error) {
      if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error;
    }
  }
  for (const executableRoot of [path.join(root, "scripts"), path.join(root, ".github/actions")]) {
    for (const scriptPath of await executableFilesBelow(executableRoot)) {
      const relativePath = path.relative(root, scriptPath);
      failures.push(
        ...validateProductionMutationSurface(relativePath, await readFile(scriptPath, "utf8")),
      );
    }
  }

  return failures;
}
