import { readFileSync } from "node:fs";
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
      - run: |
          cleanup() { rm -f "$RUNNER_TEMP/app-secrets.json" "$RUNNER_TEMP/mcp-secrets.json"; }
          trap cleanup EXIT
          node scripts/ci/write-production-secret-files.mjs
          npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app --secrets-file "$RUNNER_TEMP/app-secrets.json"
          npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env mcp --secrets-file "$RUNNER_TEMP/mcp-secrets.json"
      - run: npx wrangler versions deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app
      - run: npx wrangler triggers deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.triggers.json" --env app
      - run: node scripts/ci/verify-deployed-triggers.mjs
      - run: final-production-deployment-status
`;

describe("release-only production mutation policy", () => {
  it("uses the D1-supported quick check remotely while retaining full local restore integrity", () => {
    const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");

    expect(releaseWorkflow.match(/--command 'PRAGMA quick_check'/gu)).toHaveLength(2);
    expect(releaseWorkflow).not.toContain("--command 'PRAGMA integrity_check'");
    expect(releaseWorkflow).toContain(
      `sqlite3 "$RUNNER_TEMP/restore-proof.sqlite" 'PRAGMA integrity_check'`,
    );
  });

  it("waits for the released public custom domain through the bounded readiness verifier", () => {
    const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");

    expect(releaseWorkflow).toContain("node scripts/ci/verify-public-production-readiness.mjs");
    expect(releaseWorkflow).toContain('--config "$RUNNER_TEMP/wrangler.production.json"');
    expect(releaseWorkflow).toContain(
      "CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
    );
    expect(releaseWorkflow).toContain("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}");
  });

  it("requires every distinct production Secrets Store entry", () => {
    const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");

    expect(releaseWorkflow).toContain(
      "[.env[] | .secrets_store_secrets[]?.secret_name] | unique | length == 8",
    );
  });

  it("bootstraps every missing Worker for both structured and text-only Wrangler errors", () => {
    const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");
    const missingWorkerMessage =
      "You cannot upload a new version of a Worker that does not yet exist.";
    const bootstrapGuards = releaseWorkflow
      .split("\n")
      .filter((line) => line.includes("[code: 10211]"));

    expect(bootstrapGuards).toHaveLength(3);
    expect(bootstrapGuards.every((line) => line.includes(missingWorkerMessage))).toBe(true);

    const codeOnlyWorkflow = releaseWorkflow.replace(missingWorkerMessage, "unrelated error");
    expect(validateProductionWorkflowSource(codeOnlyWorkflow).join("\n")).toContain(
      "text-only missing-Worker upload error",
    );
  });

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

  it("rejects secret-file creation, upload and cleanup split across steps", () => {
    const separated = productionWorkflow.replace(
      `      - run: |\n          cleanup() { rm -f "$RUNNER_TEMP/app-secrets.json" "$RUNNER_TEMP/mcp-secrets.json"; }\n          trap cleanup EXIT\n          node scripts/ci/write-production-secret-files.mjs\n          npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app --secrets-file "$RUNNER_TEMP/app-secrets.json"\n          npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env mcp --secrets-file "$RUNNER_TEMP/mcp-secrets.json"`,
      `      - run: node scripts/ci/write-production-secret-files.mjs\n      - run: npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app --secrets-file "$RUNNER_TEMP/app-secrets.json"\n      - run: npx wrangler versions upload --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env mcp --secrets-file "$RUNNER_TEMP/mcp-secrets.json"\n      - run: trap cleanup EXIT`,
    );

    expect(validateProductionWorkflowSource(separated).join("\n")).toContain(
      "must share one run lifecycle",
    );
  });

  it("rejects production gates and mutations placed in sibling jobs", () => {
    const splitJob = productionWorkflow.replace(
      "      - run: node scripts/ci/verify-production-authority.mjs",
      "  authority-bypass:\n    steps:\n      - run: node scripts/ci/verify-production-authority.mjs",
    );

    expect(validateProductionWorkflowSource(splitJob).join("\n")).toContain(
      "verify-production-authority",
    );
  });

  it("rejects an additional hosted mutation in a sibling release job", () => {
    const siblingMutation = `${productionWorkflow}
  production-bypass:
    steps:
      - run: npx wrangler versions deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app
`;

    expect(validateProductionWorkflowSource(siblingMutation).join("\n")).toContain(
      "every hosted mutation must remain inside",
    );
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
      source =
        expected === "app secret file"
          ? productionWorkflow.replaceAll(markers[expected], replacement)
          : productionWorkflow.replace(markers[expected], replacement);
    }
    expect(validateProductionWorkflowSource(source).join("\n")).toContain(expected);
  });
});
