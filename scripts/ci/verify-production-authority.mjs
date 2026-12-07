#!/usr/bin/env node
/* global console */

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const FULL_COMMIT_ID = /^[0-9a-f]{40}$/u;
const REPOSITORY_NAME = /^[^/\s]+\/[^/\s]+$/u;
const REQUIRED_ARGUMENTS = [
  "checkout-sha",
  "ci-branch",
  "ci-conclusion",
  "ci-event",
  "ci-sha",
  "ci-status",
  "ci-success-conclusion",
  "ci-success-sha",
  "ci-success-status",
  "ci-workflow",
  "event-name",
  "head-repository",
  "release-authorized",
  "release-sha",
  "release-target-sha",
  "repository",
  "tag-sha",
];

function fail(message) {
  throw new Error(message);
}

function parseArguments(argumentsList) {
  const values = {};
  for (let index = 0; index < argumentsList.length; index += 2) {
    const argument = argumentsList[index];
    const value = argumentsList[index + 1];
    if (!argument?.startsWith("--") || value === undefined || value.startsWith("--")) {
      fail(`expected ${REQUIRED_ARGUMENTS.map((name) => `--${name}`).join(", ")}`);
    }
    const name = argument.slice(2);
    if (!REQUIRED_ARGUMENTS.includes(name) || Object.hasOwn(values, name)) {
      fail(`unexpected or duplicate argument --${name}`);
    }
    values[name] = value;
  }
  for (const name of REQUIRED_ARGUMENTS) {
    if (!Object.hasOwn(values, name)) fail(`--${name} is required`);
  }
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key.replaceAll(/-([a-z])/gu, (_, letter) => letter.toUpperCase()),
      value,
    ]),
  );
}

/**
 * Verify that a production job is running for the exact immutable release
 * commit after the terminal main-branch CI workflow and its ci-success job
 * succeeded for that same commit in the same repository.
 * The workflow resolves the tag, Release target and ci-success job through the
 * GitHub API and passes their values here; this helper never polls or mutates GitHub.
 */
export function verifyReleaseAuthority(values) {
  if (values.releaseAuthorized !== "true") fail("release_authorized must be true");
  if (values.eventName !== "workflow_run") {
    fail("production promotion must follow a completed CI workflow_run");
  }
  if (!REPOSITORY_NAME.test(values.repository ?? "")) {
    fail("repository must be owner/repository");
  }
  if (values.headRepository !== values.repository) {
    fail("CI workflow run must originate from the target repository");
  }
  if (values.ciWorkflow !== "CI") fail("CI gate workflow must be CI");
  if (values.ciStatus !== "completed") fail("CI workflow run must be terminal");
  if (values.ciConclusion !== "success") fail("CI workflow run must conclude success");
  if (values.ciEvent !== "push" || values.ciBranch !== "main") {
    fail("CI workflow run must be a push on main");
  }
  if (values.ciSuccessStatus !== "completed") fail("ci-success job must be terminal");
  if (values.ciSuccessConclusion !== "success") fail("ci-success job must conclude success");

  const commitFields = [
    "releaseSha",
    "checkoutSha",
    "tagSha",
    "releaseTargetSha",
    "ciSha",
    "ciSuccessSha",
  ];
  for (const field of commitFields) {
    if (!FULL_COMMIT_ID.test(values[field] ?? "")) {
      fail(`${field} must be a full commit ID`);
    }
  }
  for (const field of commitFields.slice(1)) {
    if (values[field] !== values.releaseSha) fail(`${field} must equal the released SHA`);
  }

  return { releasedSha: values.releaseSha };
}

async function main() {
  verifyReleaseAuthority(parseArguments(process.argv.slice(2)));
  console.log("Production release authority verified.");
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
