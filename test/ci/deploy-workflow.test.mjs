import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const ciWorkflow = readFileSync(path.join(repositoryRoot, ".github/workflows/ci.yml"), "utf8");
const releaseWorkflow = readFileSync(
  path.join(repositoryRoot, ".github/workflows/release.yml"),
  "utf8",
);

describe("retired staging workflows and production release workflow", () => {
  it("removes staging deployment and staging evidence workflows", () => {
    expect(existsSync(path.join(repositoryRoot, ".github/workflows/deploy.yml"))).toBe(false);
    expect(
      existsSync(path.join(repositoryRoot, ".github/workflows/non-admin-access-evidence.yml")),
    ).toBe(false);
    expect(existsSync(path.join(repositoryRoot, ".github/workflows/rate-limit-evidence.yml"))).toBe(
      false,
    );
  });

  it("runs local D1 migration, headroom, rows-read budget and bundle preflight checks in CI without staging env vars", () => {
    expect(ciWorkflow).toContain("run: just migrate-check");
    expect(ciWorkflow).toContain("node scripts/ci/selector-history-headroom.mjs");
    expect(ciWorkflow).toContain("node scripts/ci/measure-d1-rows-read.mjs");
    expect(ciWorkflow).toContain("node scripts/ci/d1-rows-read-budget.mjs");
    expect(ciWorkflow).toContain("run: just deploy-dry-run");
    expect(ciWorkflow).not.toContain("D1_DATABASE_ID:");
    expect(ciWorkflow).not.toContain("KV_NAMESPACE_ID:");
    expect(ciWorkflow).not.toContain("Validate staging");
    expect(ciWorkflow).not.toContain("Preflight all staging");
  });

  it("triggers production release from main CI completion with same-repository and ci-success guards", () => {
    expect(releaseWorkflow).toContain("workflow_run:");
    expect(releaseWorkflow).toContain("workflows: [CI]");
    expect(releaseWorkflow).toContain("types: [completed]");
    expect(releaseWorkflow).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(releaseWorkflow).toContain(
      "actions/runs/$CI_RUN_ID/attempts/$CI_RUN_ATTEMPT/jobs?per_page=100",
    );
    expect(releaseWorkflow).toContain("--ci-success-conclusion");
    expect(releaseWorkflow).not.toContain("workflow_call:");
    expect(releaseWorkflow).not.toContain("STAGING_SHA");
    expect(releaseWorkflow).not.toContain("--staging-");
  });

  it("requires the read-only browser smoke after reachability and freshness and before production success", () => {
    const production = releaseWorkflow.split("\n  production-deploy:\n")[1] ?? "";
    const reachability = production.indexOf(
      "run: |\n          node scripts/ci/authenticated-smoke.mjs",
    );
    const freshness = production.indexOf("run: node scripts/ci/await-deployed-assets.mjs");
    const smoke = production.indexOf("- name: Prove read-only production browser smoke");
    const finalStatus = production.indexOf(
      "- name: Publish final-production-deployment-status only after every gate passes",
    );

    expect(smoke, "required read-only production browser smoke step is absent").toBeGreaterThan(-1);
    expect(reachability).toBeGreaterThan(-1);
    expect(freshness).toBeGreaterThan(reachability);
    expect(smoke).toBeGreaterThan(freshness);
    expect(finalStatus).toBeGreaterThan(smoke);

    const requiredStep = production.slice(smoke, finalStatus);
    expect(requiredStep).toContain("run: node scripts/ci/run-release-browser-smoke.mjs");
    expect(requiredStep).not.toMatch(/^\s*(?:if|continue-on-error):/mu);
    const statusStep = production.slice(finalStatus).split("\n      - ")[0];
    expect(statusStep).not.toMatch(/^\s*(?:if|continue-on-error):/mu);
  });

  it("rehearses pending migrations against the production snapshot before remote migrations and deploys all nine Workers", () => {
    const boundary = releaseWorkflow.indexOf(
      "- name: Record and prove a restorable pre-migration database boundary",
    );
    const rehearsal = releaseWorkflow.indexOf(
      "- name: Rehearse pending migrations against a disposable copy of the production snapshot",
    );
    const apply = releaseWorkflow.indexOf(
      "- name: Apply migrations and prove post-migration invariants",
    );
    expect(boundary).toBeGreaterThan(-1);
    expect(rehearsal).toBeGreaterThan(boundary);
    expect(apply).toBeGreaterThan(rehearsal);
    expect(releaseWorkflow).toContain("node scripts/ci/rehearse-migrations.mjs");
    expect(releaseWorkflow).toContain(
      "- name: Build and deploy the released SMTP probe Container Worker",
    );
    expect(releaseWorkflow).toContain(
      'wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env smtp_probe --tag "$RELEASE_SHA" --containers-rollout immediate',
    );
    expect(releaseWorkflow).not.toContain("verify-environment-isolation.mjs");
    expect(releaseWorkflow).not.toContain("ISOLATION_PROOF_MARKER");
  });
});
