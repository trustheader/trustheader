import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const workflow = readFileSync(path.join(repositoryRoot, ".github/workflows/ci.yml"), "utf8");
const releaseWorkflow = readFileSync(
  path.join(repositoryRoot, ".github/workflows/release.yml"),
  "utf8",
);
const stagingIsolationMarker = "fe07031a0816d04840fa8c4df95e21e8f0d4e110-staging";

describe("production deployment workflow", () => {
  it("deploys uploaded versions and then reconciles live triggers", () => {
    expect(workflow).toContain("npx wrangler versions upload");
    expect(workflow).toContain("npx wrangler versions deploy");
    expect(workflow).toContain("npx wrangler triggers deploy");
    expect(workflow).toContain("resolve-trigger-config.mjs");
    expect(workflow).toContain("for worker_env in processor app");
    expect(workflow).toContain("verify-deployed-triggers.mjs");
    expect(workflow).not.toContain(
      'npx wrangler deploy --config "$RUNNER_TEMP/wrangler.resolved.json"',
    );
  });

  it("removes both singleton markers before migration and proves the retired route is 404", () => {
    const productionIsolationMarker = "06a48aaca4f2b2badca83479fc4f32c5bb296ddd-production";
    const stagingRemoval = workflow.indexOf("verify-environment-isolation.mjs teardown");
    const stagingMigration = workflow.indexOf("- name: Apply database migrations");
    const stagingReadiness = workflow.indexOf(
      "- name: Wait for the deployed origin to serve this build",
    );
    const stagingRouteProof = workflow.indexOf(
      'verify-environment-isolation.mjs not-found "$STAGING_ISOLATION_PROOF_MARKER"',
    );
    const productionRemoval = releaseWorkflow.indexOf("verify-environment-isolation.mjs teardown");
    const productionMigration = releaseWorkflow.indexOf(
      "- name: Record and prove a restorable pre-migration database boundary",
    );
    const productionReadiness = releaseWorkflow.indexOf(
      "- name: Wait for the deployed origin to serve this released build",
    );
    const productionRouteProof = releaseWorkflow.indexOf(
      'verify-environment-isolation.mjs not-found "$PRODUCTION_ISOLATION_PROOF_MARKER"',
    );

    expect(workflow).toContain(`STAGING_ISOLATION_PROOF_MARKER: ${stagingIsolationMarker}`);
    expect(workflow).toContain(`OPPOSITE_ISOLATION_PROOF_MARKER: ${productionIsolationMarker}`);
    expect(stagingRemoval).toBeGreaterThan(0);
    expect(stagingRemoval).toBeLessThan(stagingMigration);
    expect(workflow.slice(stagingRemoval, stagingMigration)).toContain(
      '"$STAGING_ISOLATION_PROOF_MARKER" "$OPPOSITE_ISOLATION_PROOF_MARKER"',
    );
    expect(stagingRouteProof).toBeGreaterThan(stagingReadiness);
    expect(releaseWorkflow).toContain(
      `PRODUCTION_ISOLATION_PROOF_MARKER: ${productionIsolationMarker}`,
    );
    expect(productionRemoval).toBeGreaterThan(0);
    expect(productionRemoval).toBeLessThan(productionMigration);
    expect(releaseWorkflow.slice(productionRemoval, productionMigration)).toContain(
      '"$PRODUCTION_ISOLATION_PROOF_MARKER" "$STAGING_ISOLATION_PROOF_MARKER"',
    );
    expect(productionRouteProof).toBeGreaterThan(productionReadiness);
    expect(workflow).toContain(
      'verify-environment-isolation.mjs not-found "$STAGING_ISOLATION_PROOF_MARKER"',
    );
    expect(releaseWorkflow).toContain(
      'verify-environment-isolation.mjs not-found "$PRODUCTION_ISOLATION_PROOF_MARKER"',
    );
  });
});
