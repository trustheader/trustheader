import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const workflow = readFileSync(path.join(repositoryRoot, ".github/workflows/ci.yml"), "utf8");
const releaseWorkflow = readFileSync(
  path.join(repositoryRoot, ".github/workflows/release.yml"),
  "utf8",
);
const stagingIsolationMarker =
  "fe07031a0816d04840fa8c4df95e21e8f0d4e110-staging";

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

  it("reuses the live singleton isolation marker and proves that exact marker absent in production", () => {
    expect(workflow).toContain(`ISOLATION_PROOF_MARKER: ${stagingIsolationMarker}`);
    expect(workflow).not.toContain("ISOLATION_PROOF_MARKER: ${{ github.sha }}-staging");
    expect(releaseWorkflow).toContain(
      `STAGING_ISOLATION_PROOF_MARKER: ${stagingIsolationMarker}`,
    );
    expect(releaseWorkflow).toContain(
      'verify-environment-isolation.mjs absent "$STAGING_ISOLATION_PROOF_MARKER"',
    );
  });
});
