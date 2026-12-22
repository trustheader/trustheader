import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const ciWorkflow = readFileSync(path.join(repositoryRoot, ".github/workflows/ci.yml"), "utf8");
const releaseWorkflow = readFileSync(
  path.join(repositoryRoot, ".github/workflows/release.yml"),
  "utf8",
);

describe("release workflow and its gate", () => {
  it("removes staging deployment and staging evidence workflows", () => {
    expect(existsSync(path.join(repositoryRoot, ".github/workflows/deploy.yml"))).toBe(false);
    expect(
      existsSync(path.join(repositoryRoot, ".github/workflows/non-admin-access-evidence.yml")),
    ).toBe(false);
    expect(existsSync(path.join(repositoryRoot, ".github/workflows/rate-limit-evidence.yml"))).toBe(
      false,
    );
  });

  it("runs local D1 headroom, rows-read budget and bundle preflight checks in CI without staging env vars", () => {
    // The migration apply itself is in empty-target-deploy-rehearsal.test.mjs.
    expect(ciWorkflow).toContain("run: just test");
    expect(ciWorkflow).toContain("node scripts/ci/selector-history-headroom.mjs");
    expect(ciWorkflow).toContain("node scripts/ci/measure-d1-rows-read.mjs");
    expect(ciWorkflow).toContain("node scripts/ci/d1-rows-read-budget.mjs");
    expect(ciWorkflow).toContain("run: just deploy-dry-run");
    expect(ciWorkflow).not.toContain("D1_DATABASE_ID:");
    expect(ciWorkflow).not.toContain("KV_NAMESPACE_ID:");
    expect(ciWorkflow).not.toContain("Validate staging");
    expect(ciWorkflow).not.toContain("Preflight all staging");
  });

  it("publishes a release only after a successful main CI run in the same repository", () => {
    expect(releaseWorkflow).toContain("workflow_run:");
    expect(releaseWorkflow).toContain("workflows: [CI]");
    expect(releaseWorkflow).toContain("types: [completed]");
    expect(releaseWorkflow).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(releaseWorkflow).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(releaseWorkflow).not.toContain("workflow_call:");
    expect(releaseWorkflow).not.toContain("STAGING_SHA");
    expect(releaseWorkflow).not.toContain("--staging-");
  });
});
