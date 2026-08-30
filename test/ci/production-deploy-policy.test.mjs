import { describe, expect, it } from "vitest";

import {
  validateProductionMutationSurface,
  validateProductionWorkflowSource,
} from "../../scripts/policy/production-deploy.mjs";

const productionWorkflow = `
name: Release
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
jobs:
  release-please:
    outputs:
      release_created: \${{ steps.release.outputs.release_created }}
      sha: \${{ steps.release.outputs.sha }}
      tag_name: \${{ steps.release.outputs.tag_name }}
  production-deploy:
    needs: release-please
    if: needs.release-please.outputs.release_created == 'true'
    environment: release
    env:
      DEPLOYMENT_ENVIRONMENT: production
    steps:
      - run: node scripts/ci/verify-production-authority.mjs
      - run: node scripts/ci/prepare-production-config.mjs
      - run: node scripts/ci/write-production-secret-files.mjs
      - run: npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app --secrets-file "$RUNNER_TEMP/app-secrets.json"
      - run: npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env mcp --secrets-file "$RUNNER_TEMP/mcp-secrets.json"
      - run: trap cleanup EXIT
      - run: npx wrangler versions deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app
      - run: npx wrangler triggers deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.triggers.json" --env app
      - run: node scripts/ci/verify-deployed-triggers.mjs
      - run: final-production-deployment-status
`;

describe("release-only production mutation policy", () => {
  it("accepts the self-contained release-created production boundary", () => {
    expect(validateProductionWorkflowSource(productionWorkflow)).toEqual([]);
    expect(
      validateProductionMutationSurface(".github/workflows/release.yml", productionWorkflow),
    ).toEqual([]);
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

  it.each([
    ["workflow_dispatch: {}", "workflow_run"],
    ["if: always()", "release_created"],
    ["environment: production", "release GitHub environment"],
    ["run: echo skipped", "verify-production-authority"],
    ["run: echo skipped", "prepare-production-config"],
    ["run: echo skipped", "write-production-secret-files"],
    ["run: echo skipped", "strict upload"],
    ["run: echo skipped", "app secret file"],
    ["run: echo skipped", "final deployment status"],
  ])("rejects a release workflow that loses the %s boundary", (replacement, expected) => {
    const mutations = {
      "environment: production": productionWorkflow.replace("environment: release", replacement),
      "if: always()": productionWorkflow.replace(
        "if: needs.release-please.outputs.release_created == 'true'",
        replacement,
      ),
      "run: echo skipped": undefined,
      "workflow_dispatch: {}": productionWorkflow.replace(
        "workflow_run:\n    workflows: [CI]\n    types: [completed]",
        replacement,
      ),
    };
    let source = mutations[replacement];
    if (replacement === "run: echo skipped") {
      const markers = {
        "verify-production-authority": "node scripts/ci/verify-production-authority.mjs",
        "prepare-production-config": "node scripts/ci/prepare-production-config.mjs",
        "write-production-secret-files": "node scripts/ci/write-production-secret-files.mjs",
        "strict upload": "--strict",
        "app secret file": '"$RUNNER_TEMP/app-secrets.json"',
        "final deployment status": "final-production-deployment-status",
      };
      source = productionWorkflow.replace(markers[expected], replacement);
    }
    expect(validateProductionWorkflowSource(source).join("\n")).toContain(expected);
  });
});
