#!/usr/bin/env node
/* global console */

import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import process from "node:process";

const workers = [
  "app",
  "ingest",
  "mcp",
  "processor",
  "public",
  "relay",
  "relay_control",
  "report_auth_dns",
  "smtp_probe",
];
const tagPattern = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;
const shaPattern = /^[0-9a-f]{40}$/u;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const idPattern = /^[1-9][0-9]*$/u;

function fail(message) {
  throw new Error(message);
}

function matches(pattern, value) {
  return typeof value === "string" && value === value.trim() && pattern.test(value);
}

function hasKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function git(args, errorMessage) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_ALLOW_PROTOCOL: "",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
  if (result.status !== 0) fail(errorMessage);
  return result.stdout.trim();
}

function tagCommit(tag) {
  const sha = git(
    ["rev-parse", "--verify", "--end-of-options", `refs/tags/${tag}^{commit}`],
    "both release tags must resolve to local commits",
  );
  if (!matches(shaPattern, sha)) fail("release tag did not resolve to a full commit SHA");
  return sha;
}

function readEvidence(filePath, tag, sha) {
  let record;
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 16_384) fail("invalid evidence file");
    record = JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    fail("known-good evidence must be a readable JSON file of at most 16 KiB");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (
    !hasKeys(record, [
      "schemaVersion",
      "tag",
      "sourceSha",
      "runId",
      "runAttempt",
      "productionDeploymentId",
      "productionStatus",
      "workers",
    ]) ||
    record.schemaVersion !== 1 ||
    record.tag !== tag ||
    record.sourceSha !== sha ||
    record.productionStatus !== "success" ||
    !matches(idPattern, record.runId) ||
    !Number.isSafeInteger(record.runAttempt) ||
    record.runAttempt < 1 ||
    !matches(idPattern, record.productionDeploymentId)
  ) {
    fail("known-good evidence does not match the named tag, commit and successful production gate");
  }
  if (!Array.isArray(record.workers) || record.workers.length !== workers.length) {
    fail("known-good evidence must cover all nine Workers");
  }
  const versions = new Map();
  const seenIds = new Set();
  for (const worker of record.workers) {
    if (
      !hasKeys(worker, ["environment", "versionId", "sourceSha", "trafficPercentage"]) ||
      !workers.includes(worker.environment) ||
      versions.has(worker.environment) ||
      !matches(uuidPattern, worker.versionId) ||
      seenIds.has(worker.versionId) ||
      worker.trafficPercentage !== 100 ||
      worker.sourceSha !== sha
    ) {
      fail("each Worker must have one distinct, fully deployed version for the known-good commit");
    }
    versions.set(worker.environment, worker.versionId);
    seenIds.add(worker.versionId);
  }
  return {
    runId: record.runId,
    runAttempt: record.runAttempt,
    productionDeploymentId: record.productionDeploymentId,
    workers: workers.map((environment) => ({ environment, versionId: versions.get(environment) })),
  };
}

function plan(args) {
  const [mode, knownGoodTag, failedTag, evidencePath] = args;
  if (
    args.length !== 4 ||
    mode !== "--dry-run" ||
    !matches(tagPattern, knownGoodTag) ||
    !matches(tagPattern, failedTag) ||
    knownGoodTag === failedTag ||
    evidencePath === ""
  ) {
    fail(
      "usage: release-recovery-plan.mjs --dry-run <known-good-tag> <failed-tag> <private-evidence.json>",
    );
  }
  if (
    git(["rev-parse", "--is-shallow-repository"], "local Git history is unavailable") !== "false"
  ) {
    fail("complete local release history is required");
  }
  const knownGoodSha = tagCommit(knownGoodTag);
  const failedSha = tagCommit(failedTag);
  if (knownGoodSha === failedSha) fail("the two releases resolve to the same commit");
  git(
    ["merge-base", "--is-ancestor", knownGoodSha, failedSha],
    "the known-good release must be in the failed release's history",
  );
  const { workers: inventory, ...provenance } = readEvidence(
    evidencePath,
    knownGoodTag,
    knownGoodSha,
  );
  const compatibilityChanges = [
    ["d1-migrations", ["migrations/"]],
    [
      "worker-configuration",
      [
        "wrangler.jsonc",
        "config/deployment-environments.json",
        "scripts/ci/resolve-config.mjs",
        "scripts/ci/prepare-production-config.mjs",
        "scripts/ci/protected-routes.mjs",
        ".github/workflows/release.yml",
      ],
    ],
    ["container-build", ["container/"]],
  ]
    .filter(([, paths]) =>
      git(
        [
          "log",
          "--full-history",
          "-1",
          "--format=%H",
          `${knownGoodSha}..${failedSha}`,
          "--",
          ...paths,
        ],
        "could not inspect release history for compatibility changes",
      ),
    )
    .map(([label]) => label);
  return {
    dryRun: true,
    knownGood: { tag: knownGoodTag, sourceSha: knownGoodSha, ...provenance },
    failed: { tag: failedTag, sourceSha: failedSha },
    workers: inventory,
    compatibilityChanges,
    nextStep:
      compatibilityChanges.length === 0
        ? "fix-forward-preferred; revert-pr-needs-compatibility-review"
        : "fix-forward-required",
  };
}

try {
  console.log(JSON.stringify(plan(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(
    `Recovery plan refused: ${error instanceof Error ? error.message : "invalid input"}`,
  );
  process.exitCode = 1;
}
