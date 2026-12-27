import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  validateProductionMutationSurface,
  validateReleasePleaseConfig,
  validateReleaseWorkflowSource,
} from "../../scripts/policy/production-deploy.mjs";

const releaseWorkflow = `
name: Release
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
jobs:
  immutable-release:
    if: github.event.workflow_run.head_repository.full_name == github.repository
    concurrency:
      group: immutable-release-\${{ github.event.workflow_run.head_sha }}
      queue: max
    outputs:
      release_authorized: \${{ steps.release.outputs.release_authorized }}
      release_created: \${{ steps.release.outputs.release_created }}
      sha: \${{ steps.release.outputs.sha }}
      tag_name: \${{ steps.release.outputs.tag_name }}
    steps:
      - name: Check out the exact tested workflow SHA
        uses: actions/checkout@immutable
        with:
          ref: \${{ github.event.workflow_run.head_sha }}
      - name: Create and read back the immutable GitHub release
        id: release
        run: node scripts/ci/create-immutable-release.mjs
      - name: Append migration inventory to the GitHub Release
        run: append-migration-inventory
  release-please:
    steps:
      - name: Maintain release pull request
        uses: googleapis/release-please-action@immutable
        with:
          config-file: release-please-config.json
          manifest-file: .release-please-manifest.json
          skip-github-release: true
`;

describe("release-only production mutation policy", () => {
  it("accepts the checked-in release workflow and a minimal equivalent", () => {
    const checkedIn = readFileSync(".github/workflows/release.yml", "utf8");
    for (const source of [releaseWorkflow, checkedIn]) {
      expect(validateReleaseWorkflowSource(source)).toEqual([]);
      expect(validateProductionMutationSurface(".github/workflows/release.yml", source)).toEqual(
        [],
      );
    }
  });

  it("rejects top-level concurrency that can replace an exact-SHA authority event", () => {
    const lossyQueue = releaseWorkflow.replace(
      "jobs:",
      "concurrency:\n  group: release-main\n  cancel-in-progress: false\njobs:",
    );

    expect(validateReleaseWorkflowSource(lossyQueue).join("\n")).toContain("discard");
  });

  it("rejects a commented-out creator followed by a successful no-op", () => {
    const disabled = releaseWorkflow.replace(
      "        run: node scripts/ci/create-immutable-release.mjs",
      "        run: |\n          # node scripts/ci/create-immutable-release.mjs\n          true",
    );

    expect(validateReleaseWorkflowSource(disabled).join("\n")).toContain(
      "create-immutable-release.mjs",
    );
  });

  it("rejects continue-on-error on an authority step", () => {
    const ignoredFailure = releaseWorkflow.replace(
      "        id: release",
      "        id: release\n        continue-on-error: true",
    );

    expect(validateReleaseWorkflowSource(ignoredFailure).join("\n")).toContain("continue-on-error");
  });

  it("rejects release inventory before immutable creation and readback", () => {
    const creation = `      - name: Create and read back the immutable GitHub release\n        id: release\n        run: node scripts/ci/create-immutable-release.mjs\n`;
    const inventory = `      - name: Append migration inventory to the GitHub Release\n        run: append-migration-inventory\n`;
    const reordered = releaseWorkflow.replace(`${creation}${inventory}`, `${inventory}${creation}`);

    expect(validateReleaseWorkflowSource(reordered).join("\n")).toContain("must precede");
  });

  it("rejects checkout target drift away from workflow_run.head_sha", () => {
    const drifted = releaseWorkflow.replace(
      "ref: ${{ github.event.workflow_run.head_sha }}",
      "ref: main",
    );

    expect(validateReleaseWorkflowSource(drifted).join("\n")).toContain("workflow_run.head_sha");
  });

  it("rejects release-please action drift into immutable release creation", () => {
    const drifted = releaseWorkflow.replace(
      "run: node scripts/ci/create-immutable-release.mjs",
      "uses: googleapis/release-please-action@immutable",
    );

    expect(validateReleaseWorkflowSource(drifted).join("\n")).toContain(
      "release-please must not create",
    );
  });

  it("requires release-please to remain PR-maintenance-only", () => {
    expect(validateReleasePleaseConfig({ "skip-github-release": true })).toEqual([]);
    expect(validateReleasePleaseConfig({ "skip-github-release": false }).join("\n")).toContain(
      "skip-github-release",
    );
  });

  it.each([
    ["          skip-github-release: true\n", "skip-github-release"],
    ["skip-github-release: true", "skip-github-release: false"],
    ["config-file: release-please-config.json", "config-file: alternate.json"],
    ["manifest-file: .release-please-manifest.json", "manifest-file: alternate.json"],
  ])("rejects release-please action input drift from %s", (current, replacement) => {
    const drifted = releaseWorkflow.replace(current, replacement);

    expect(validateReleaseWorkflowSource(drifted)).not.toEqual([]);
  });

  it.each([
    "    environment: release",
    "          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}",
    "          CF_ACCESS_CLIENT_ID: ${{ secrets['CF_ACCESS_CLIENT_ID'] }}",
    "          CONFIG: ${{ secrets.DEPLOYMENT_PROTECTED_CONFIG }}",
    "          TOKEN: ${{ secrets.PRODUCTION_MCP_AUTH_TOKEN }}",
    '      - run: npx wrangler deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.resolved.json" --env app',
  ])("rejects a production credential or mutation in the release workflow: %s", (line) => {
    expect(
      validateProductionMutationSurface(
        ".github/workflows/release.yml",
        `${releaseWorkflow}${line}\n`,
      ),
    ).not.toEqual([]);
  });

  it("rejects an explicit production mutation in any other workflow", () => {
    const source = `
env:
  DEPLOYMENT_ENVIRONMENT: production
steps:
  - run: npx wrangler versions deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app
`;
    expect(validateProductionMutationSurface(".github/workflows/ci.yml", source)).not.toEqual([]);
  });

  it("rejects a script that offers a hosted production mutation path", () => {
    const source = `
const target = "--deployment-environment production";
exec("wrangler d1 migrations apply DB --remote --config /tmp/wrangler.production.json");
`;
    expect(validateProductionMutationSurface("scripts/deploy.mjs", source)).not.toEqual([]);
  });

  it("does not classify local migrations or bundle dry-runs as hosted mutation", () => {
    const source =
      "DEPLOYMENT_ENVIRONMENT=production wrangler d1 migrations apply DB --local --cwd /tmp --config /tmp/wrangler.jsonc && wrangler deploy --dry-run --cwd /tmp --config /tmp/wrangler.jsonc";
    expect(validateProductionMutationSurface("package.json", source)).toEqual([]);
  });

  it("rejects a release workflow that anything but completed main CI can start", () => {
    const dispatched = releaseWorkflow.replace(
      "workflow_run:\n    workflows: [CI]\n    types: [completed]",
      "workflow_dispatch: {}",
    );
    expect(validateReleaseWorkflowSource(dispatched).join("\n")).toContain("workflow_run");
  });

  it("checks the Cloudflare API host strictly without matching unrelated hostnames", () => {
    const mutating = `
const target = "prd-trustheader";
exec("curl -X POST https://api.cloudflare.com/client/v4/accounts/example/workers");
`;
    const templatedPath = `
const target = "prd-trustheader";
exec(\`curl -X POST https://api.cloudflare.com/client/v4/accounts/\${account}/workers\`);
`;
    expect(validateProductionMutationSurface("scripts/deploy.mjs", mutating)).not.toEqual([]);
    expect(validateProductionMutationSurface("scripts/deploy.mjs", templatedPath)).not.toEqual([]);

    for (const spoofedTarget of [
      "https://not-api.cloudflare.com.example.invalid/test",
      "https://evil.example/api.cloudflare.com",
      "https://api.cloudflare.com.evil.example/client/v4",
      "https://evil.example/client/v4?next=https://api.cloudflare.com",
      "https://api.cloudflare.com@evil.example/client/v4",
      "/api.cloudflare.com/client/v4",
      "ftp://api.cloudflare.com/client/v4",
    ]) {
      const source = `
const target = "prd-trustheader";
exec("curl -X POST ${spoofedTarget}");
`;
      expect(validateProductionMutationSurface("scripts/deploy.mjs", source)).toEqual([]);
    }
  });
});
