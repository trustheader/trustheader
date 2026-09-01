import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const workflow = readFileSync(path.join(repositoryRoot, ".github/workflows/ci.yml"), "utf8");
const releaseWorkflow = readFileSync(
  path.join(repositoryRoot, ".github/workflows/release.yml"),
  "utf8",
);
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
});
