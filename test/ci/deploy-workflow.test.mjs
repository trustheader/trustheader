import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const workflow = readFileSync(path.join(repositoryRoot, ".github/workflows/deploy.yml"), "utf8");
const releaseWorkflow = readFileSync(
  path.join(repositoryRoot, ".github/workflows/release.yml"),
  "utf8",
);
describe("production deployment workflow", () => {
  it("waits for successful main CI and checks out its exact head SHA", () => {
    expect(workflow).toContain("name: Deploy");
    expect(workflow).toContain("workflows: [CI]");
    expect(workflow).toContain("types: [completed]");
    expect(workflow).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(workflow).toContain("github.event.workflow_run.event == 'push'");
    expect(workflow).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(workflow).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(workflow).toContain("TESTED_SHA: ${{ github.event.workflow_run.head_sha }}");
    expect(workflow).toContain("ref: ${{ github.event.workflow_run.head_sha }}");
    expect(workflow).toContain("group: dmarc-reporties-publish");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(releaseWorkflow).toContain("workflow_run:");
    expect(releaseWorkflow).toContain("workflows: [CI]");
    expect(releaseWorkflow).not.toContain("workflow_call:");
  });

  it("deploys the Container Worker separately, then ordinary versions, then live triggers", () => {
    expect(workflow).toContain("- name: Build and deploy the SMTP probe Container Worker");
    expect(workflow).toContain(
      'wrangler deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.resolved.json" --env smtp_probe --tag "$TESTED_SHA" --containers-rollout immediate',
    );
    expect(workflow).toContain("npx wrangler versions upload");
    expect(workflow).toContain("npx wrangler versions deploy");
    expect(workflow).toContain(
      "for worker_env in ingest processor report_auth_dns app mcp public; do",
    );
    expect(workflow).not.toContain(
      "for worker_env in smtp_probe ingest processor report_auth_dns app mcp public; do\n            set +e",
    );
    expect(workflow).toContain("npx wrangler triggers deploy");
    expect(workflow).toContain("resolve-trigger-config.mjs");
    expect(workflow).toContain("for worker_env in processor app");
    expect(workflow).toContain("verify-deployed-triggers.mjs");
    expect(releaseWorkflow).toContain(
      "- name: Build and deploy the released SMTP probe Container Worker",
    );
    expect(releaseWorkflow).toContain(
      'wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env smtp_probe --tag "$RELEASE_SHA" --containers-rollout immediate',
    );
    expect(releaseWorkflow).not.toContain(
      "for worker_env in smtp_probe processor report_auth_dns ingest public app mcp; do",
    );
  });

  it("bootstraps a renamed staging Worker without mutating its routes or triggers", () => {
    const bootstrapWrite = workflow.indexOf('"$RUNNER_TEMP/wrangler.staging-bootstrap.json"');
    const ordinaryUpload = workflow.indexOf("- name: Upload all ordinary Worker versions");

    expect(bootstrapWrite).toBeGreaterThan(-1);
    expect(bootstrapWrite).toBeLessThan(ordinaryUpload);
    expect(workflow).toContain("del(.value.routes, .value.triggers)");
    expect(workflow).toContain(
      'wrangler deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.staging-bootstrap.json" --env "$worker_env"',
    );
  });

  it("does not retain the completed isolation-proof orchestration", () => {
    expect(workflow).not.toContain("verify-environment-isolation.mjs");
    expect(workflow).not.toContain("ISOLATION_PROOF_MARKER");
    expect(releaseWorkflow).not.toContain("verify-environment-isolation.mjs");
    expect(releaseWorkflow).not.toContain("ISOLATION_PROOF_MARKER");
    expect(workflow).toContain("- name: Apply database migrations");
    expect(releaseWorkflow).toContain(
      "- name: Record and prove a restorable pre-migration database boundary",
    );
  });

  it("bounds the managed-record browser fixture around the deployed proof", () => {
    const setup = workflow.indexOf("- name: Prepare managed-record browser proof fixture");
    const exercise = workflow.indexOf(
      "- name: Exercise deployed application as an authenticated person",
    );
    const teardown = workflow.indexOf("- name: Remove managed-record browser proof fixture");
    expect(setup).toBeGreaterThan(-1);
    expect(exercise).toBeGreaterThan(setup);
    expect(teardown).toBeGreaterThan(exercise);
    expect(workflow.slice(setup, exercise)).toMatch(/id: managed_record_fixture_setup\n/u);
    expect(workflow.slice(teardown, teardown + 500)).toContain(
      "if: ${{ always() && steps.managed_record_fixture_setup.outcome != 'skipped' }}",
    );
    expect(workflow).toContain("wave77-managed-records-setup.sql");
    expect(workflow).toContain("wave77-managed-records-teardown.sql");
  });
});
