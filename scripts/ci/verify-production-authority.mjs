#!/usr/bin/env node
/* global console */

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const FULL_COMMIT_ID = /^[0-9a-f]{40}$/u;
const REQUIRED_ARGUMENTS = [
  "checkout-sha",
  "event-name",
  "release-authorized",
  "release-sha",
  "release-target-sha",
  "staging-branch",
  "staging-conclusion",
  "staging-event",
  "staging-sha",
  "staging-status",
  "staging-workflow",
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
 * commit after the terminal staging canary for that same commit succeeded.
 * The workflow resolves the tag and Release target through the GitHub API and
 * passes only their commit IDs here; this helper never polls or mutates GitHub.
 */
export function verifyReleaseAuthority(values) {
  if (values.releaseAuthorized !== "true") fail("release_authorized must be true");
  if (values.eventName !== "workflow_run") {
    fail("production promotion must follow a completed staging workflow_run");
  }
  if (values.stagingWorkflow !== "CI") fail("staging canary workflow must be CI");
  if (values.stagingStatus !== "completed") fail("staging canary must be terminal");
  if (values.stagingConclusion !== "success") fail("staging canary must conclude success");
  if (values.stagingEvent !== "push" || values.stagingBranch !== "main") {
    fail("staging canary must be the main-branch push deployment");
  }

  const commitFields = ["releaseSha", "checkoutSha", "tagSha", "releaseTargetSha", "stagingSha"];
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
