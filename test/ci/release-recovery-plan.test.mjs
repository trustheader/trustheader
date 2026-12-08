import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../scripts/ci/release-recovery-plan.mjs", import.meta.url),
);
const roles = [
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
const goodTag = "v0.0.1";
const badTag = "v0.0.2";
let scratch;
let evidencePath;
let evidence;

function git(...args) {
  const run = spawnSync("git", args, {
    cwd: scratch,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: path.join(scratch, "absent-git-config"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
  if (run.status !== 0) throw new Error(`Synthetic Git fixture failed: ${run.stderr}`);
  return run.stdout.trim();
}

function write(name, text) {
  writeFileSync(path.join(scratch, name), text);
}

function commit() {
  git("add", "--", "app.txt", "wrangler.jsonc");
  git(
    "-c",
    "user.name=Synthetic",
    "-c",
    "user.email=synthetic@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "synthetic release",
  );
}

function run(...args) {
  writeFileSync(evidencePath, JSON.stringify(evidence));
  return spawnSync(process.execPath, [script, ...args], {
    cwd: scratch,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
}

function dryRun(tag = badTag) {
  return run("--dry-run", goodTag, tag, evidencePath);
}

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "release-recovery-"));
  evidencePath = path.join(scratch, "evidence.json");
  git("init", "--quiet", "--template=", "--object-format=sha1");
  write("app.txt", "good");
  write("wrangler.jsonc", "{}\n");
  commit();
  git("tag", goodTag);
  const sourceSha = git("rev-parse", "HEAD");
  write("app.txt", "regression");
  commit();
  git("tag", badTag);
  evidence = {
    schemaVersion: 1,
    tag: goodTag,
    sourceSha,
    runId: "123",
    runAttempt: 1,
    productionDeploymentId: "234",
    productionStatus: "success",
    workers: roles.map((environment, index) => ({
      environment,
      sourceSha,
      versionId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      trafficPercentage: 100,
    })),
  };
});

afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

describe("dry-only release recovery plan", () => {
  it("prints every recorded version from the named healthy release, including the container Worker", () => {
    const result = dryRun();
    expect(result.status, "the offline recovery plan must succeed on complete evidence").toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan).toMatchObject({
      dryRun: true,
      knownGood: { tag: goodTag, sourceSha: evidence.sourceSha },
      failed: { tag: badTag, sourceSha: git("rev-parse", "HEAD") },
      workers: evidence.workers.map(({ environment, versionId }) => ({ environment, versionId })),
      compatibilityChanges: [],
      nextStep: "fix-forward-preferred; revert-pr-needs-compatibility-review",
    });
    expect(result.stdout).not.toMatch(/wrangler|--apply/u);
  });

  it.each([
    ["incomplete roster", (record) => record.workers.pop()],
    [
      "repeated role",
      (record) => {
        record.workers[0].environment = "ingest";
      },
    ],
    [
      "repeated version",
      (record) => {
        record.workers[0].versionId = record.workers[1].versionId;
      },
    ],
    [
      "malformed version ID",
      (record) => {
        record.workers[0].versionId = "not-a-version";
      },
    ],
    [
      "partial traffic",
      (record) => {
        record.workers[0].trafficPercentage = 99;
      },
    ],
    [
      "other Worker source",
      (record) => {
        record.workers[0].sourceSha = git("rev-parse", "HEAD");
      },
    ],
    [
      "missing success",
      (record) => {
        record.productionStatus = "failure";
      },
    ],
    [
      "wrong tag commit",
      (record) => {
        record.sourceSha = git("rev-parse", "HEAD");
      },
    ],
  ])("rejects %s without printing a partial plan", (_reason, change) => {
    change(evidence);
    const result = dryRun();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^Recovery plan refused:/u);
    expect(result.stdout).toBe("");
  });

  it("does not accept a branch instead of a locally present release tag or support an apply mode", () => {
    git("branch", "v0.0.9");
    const missingTag = dryRun("v0.0.9");
    const apply = run("--apply", goodTag, badTag, evidencePath);
    for (const result of [missingTag, apply]) {
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^Recovery plan refused:/u);
      expect(result.stdout).toBe("");
    }
  });

  it("requires fix-forward when release history touched deployment config, even if the files now match", () => {
    write("wrangler.jsonc", '{"changed":true}\n');
    commit();
    write("wrangler.jsonc", "{}\n");
    commit();
    git("tag", "v0.0.3");
    const result = dryRun("v0.0.3");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      compatibilityChanges: ["worker-configuration"],
      nextStep: "fix-forward-required",
    });
  });
});
