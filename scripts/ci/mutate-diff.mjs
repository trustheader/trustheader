#!/usr/bin/env node
/* global console, process */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_TARGETS = ["src/assessment/scoring.ts", "src/assessment/checks/dkim/record.ts"];
const BASE_REF = process.env.STRYKER_BASE_REF ?? "origin/main";

function runGit(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function isAssessmentSource(filePath) {
  return (
    filePath.startsWith("src/assessment/") &&
    filePath.endsWith(".ts") &&
    !filePath.endsWith(".test.ts") &&
    !filePath.endsWith(".d.ts")
  );
}

function resolveDiffHunks(baseRef) {
  const addedOrUntracked = new Set([
    ...runGit(["diff", "--name-only", "--diff-filter=A", baseRef, "--", "src/assessment/"])
      .split("\n")
      .map((line) => line.trim())
      .filter(isAssessmentSource),
    ...runGit(["ls-files", "--others", "--exclude-standard", "--", "src/assessment/"])
      .split("\n")
      .map((line) => line.trim())
      .filter(isAssessmentSource),
  ]);

  const targets = new Set(addedOrUntracked);
  const patch = runGit([
    "diff",
    "--unified=0",
    "--diff-filter=CMRT",
    baseRef,
    "--",
    "src/assessment/",
  ]);

  let currentFile = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ b/")) {
      const candidate = line.slice(6).trim();
      currentFile =
        isAssessmentSource(candidate) && !addedOrUntracked.has(candidate) ? candidate : null;
      continue;
    }
    if (currentFile === null || !line.startsWith("@@ ")) continue;
    const match = /\+(\d+)(?:,(\d+))?/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count <= 0) continue;
    targets.add(`${currentFile}:${String(start)}-${String(start + count - 1)}`);
  }

  return [...targets];
}

function resolveTestTargets(testFiles) {
  const targets = new Set();
  const importPattern = /\bfrom\s+["']([^"']+)["']/gu;
  for (const testFile of testFiles) {
    if (!existsSync(testFile)) continue;
    const mirror = testFile
      .replace(/^test\/assessment\//, "src/assessment/")
      .replace(/\.test\.ts$/, ".ts");
    if (isAssessmentSource(mirror) && existsSync(mirror)) {
      targets.add(mirror);
      continue;
    }
    const source = readFileSync(testFile, "utf8");
    const testDirectory = path.dirname(testFile);
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1];
      if (!specifier?.startsWith(".")) continue;
      const base = path.posix.normalize(path.posix.join(testDirectory, specifier));
      for (const candidate of [`${base}.ts`, `${base}/index.ts`, base]) {
        if (isAssessmentSource(candidate) && existsSync(candidate)) {
          targets.add(candidate);
          break;
        }
      }
    }
  }
  return [...targets];
}

function resolveDirtyTestTargets() {
  const dirtyTests = [
    ...runGit(["diff", "--name-only", "HEAD", "--", "test/assessment/"]).split("\n"),
    ...runGit(["ls-files", "--others", "--exclude-standard", "--", "test/assessment/"]).split("\n"),
  ]
    .map((line) => line.trim())
    .filter((filePath) => filePath.endsWith(".ts"));

  if (dirtyTests.length === 0) return [];
  return resolveTestTargets(dirtyTests);
}

function main() {
  const sourceTargets = resolveDiffHunks(BASE_REF);
  const dirtyTestTargets = sourceTargets.length > 0 ? [] : resolveDirtyTestTargets();
  const targets =
    sourceTargets.length > 0
      ? sourceTargets
      : dirtyTestTargets.length > 0
        ? dirtyTestTargets
        : DEFAULT_TARGETS;
  const mutateArg = targets.join(",");
  console.log(`mutate-diff: mutating ${mutateArg}`);

  const strykerBin = path.resolve("node_modules/.bin/stryker");
  const result = spawnSync(
    strykerBin,
    ["run", "stryker.config.mjs", "--incremental", "-m", mutateArg],
    {
      stdio: "inherit",
    },
  );
  process.exitCode = result.status ?? 1;
}

main();
