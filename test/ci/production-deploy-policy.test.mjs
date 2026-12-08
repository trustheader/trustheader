import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  validateProductionMutationSurface,
  validateProductionWorkflowSource,
  validateReleasePleaseConfig,
} from "../../scripts/policy/production-deploy.mjs";

function uploadPath(output, target) {
  const exit = `${output.replace(/_output$/u, "")}_exit`;
  const secrets =
    target === "$worker_env" ? "" : ` --secrets-file "$RUNNER_TEMP/${target}-secrets.json"`;
  const command = `npx wrangler versions upload --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env "${target}"${secrets}`;
  return `          set +e
          ${output}="$(${command.replace("upload --cwd", "upload --strict --cwd")} 2>&1)"
          ${exit}=$?
          set -e
          if [[ $${exit} -ne 0 ]]; then
            if [[ "$${output}" == *'last updated via the script API'* && "$${output}" == *'Aborting the upload operation because of conflicts'* ]]; then
              ${output}="$(${command})"
            else
              exit "$${exit}"
            fi
          fi`.replaceAll(
    `--env "${target}"`,
    target === "$worker_env" ? `--env "${target}"` : `--env ${target}`,
  );
}

const productionWorkflow = `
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
  production-deploy:
    needs: immutable-release
    if: needs.immutable-release.outputs.release_authorized == 'true'
    environment: release
    env:
      DEPLOYMENT_ENVIRONMENT: production
    concurrency:
      group: dmarc-reporties-production-deploy
      queue: max
    steps:
      - run: node scripts/ci/verify-production-authority.mjs --ci-success-conclusion success
      - run: node scripts/ci/prepare-production-config.mjs
      - name: Record and prove a restorable pre-migration database boundary
        run: restorable-boundary
      - name: Rehearse pending migrations against a disposable copy of the production snapshot
        run: node scripts/ci/rehearse-migrations.mjs --sqlite "$RUNNER_TEMP/restore-proof.sqlite" --migrations-dir migrations
      - run: |
          cleanup() { rm -f "$RUNNER_TEMP/app-secrets.json" "$RUNNER_TEMP/mcp-secrets.json"; }
          trap cleanup EXIT
          node scripts/ci/write-production-secret-files.mjs
${uploadPath("app_output", "app")}
${uploadPath("mcp_output", "mcp")}
      - name: Upload the ordinary Workers
        run: |
${uploadPath("upload_output", "$worker_env")}
      - run: npx wrangler versions deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app
      - run: npx wrangler triggers deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app
      - run: node scripts/ci/verify-deployed-triggers.mjs
      - name: Wait for the deployed origin to serve this released build
        run: await-deployed-assets
      - name: Publish final-production-deployment-status only after every gate passes
        run: final-production-deployment-status
`;

describe("release-only production mutation policy", () => {
  it("uses the D1-supported quick check remotely while retaining full local restore integrity", () => {
    const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");

    expect(releaseWorkflow.match(/--command 'PRAGMA quick_check'/gu)).toHaveLength(2);
    expect(releaseWorkflow).not.toContain("--command 'PRAGMA integrity_check'");
    expect(releaseWorkflow).toContain('restore_db="$RUNNER_TEMP/restore-proof.sqlite"');
    expect(releaseWorkflow).toContain(
      'sqlite3 -batch -bail -init /dev/null -readonly "$restore_db" "$1"',
    );
    expect(releaseWorkflow).toContain(
      "boundary_phase local-integrity-check check_restore 'PRAGMA integrity_check' ok",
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
      "[.env[] | .secrets_store_secrets[]?.secret_name] | unique | length == 11",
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

  it("overrides a script-API conflict on every strict upload, and only that conflict", () => {
    const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");
    const scriptApiGuards = releaseWorkflow
      .split("\n")
      .filter((line) => line.includes("last updated via the script API"));

    // One per strict upload path: the six-Worker loop, app and MCP. An
    // out-of-band binding write strands the next release otherwise, and it
    // strands it after migrations have already applied.
    expect(scriptApiGuards).toHaveLength(3);
    expect(
      scriptApiGuards.every((line) =>
        line.includes("Aborting the upload operation because of conflicts"),
      ),
    ).toBe(true);

    const withoutGuard = releaseWorkflow.replaceAll("last updated via the script API", "unrelated");
    expect(validateProductionWorkflowSource(withoutGuard).join("\n")).toContain(
      "retry without --strict",
    );

    const looseGuard = releaseWorkflow.replaceAll(
      "Aborting the upload operation because of conflicts",
      "some other conflict",
    );
    expect(validateProductionWorkflowSource(looseGuard).join("\n")).toContain(
      "cannot swallow an unrelated strict conflict",
    );
  });

  it("accepts the self-contained immutable-release production boundary", () => {
    expect(validateProductionWorkflowSource(productionWorkflow)).toEqual([]);
    expect(
      validateProductionMutationSurface(".github/workflows/release.yml", productionWorkflow),
    ).toEqual([]);
  });

  it.each(["upload_output", "app_output", "mcp_output"])(
    "rejects a missing conflict guard for %s even when the other paths remain guarded",
    (output) => {
      const workflow = readFileSync(".github/workflows/release.yml", "utf8");
      const guard = workflow
        .split("\n")
        .find(
          (line) =>
            line.includes(`"$${output}"`) && line.includes("last updated via the script API"),
        );
      expect(guard).toBeDefined();
      const missing = workflow.replace(
        guard,
        guard.replace("last updated via the script API", "unrelated"),
      );
      expect(validateProductionWorkflowSource(missing).join("\n")).toContain(
        "retry without --strict",
      );
      // A third copy of another path's guard must not replace this path's guard.
      const other = workflow
        .split("\n")
        .find(
          (line) =>
            !line.includes(`"$${output}"`) && line.includes("last updated via the script API"),
        );
      expect(
        validateProductionWorkflowSource(missing.replace(other, `${other}\n${other}`)).join("\n"),
      ).toContain("retry without --strict");
    },
  );

  it.each(["upload_output", "app_output", "mcp_output"])(
    "rejects a loose conflict conjunction or strict retry for %s",
    (output) => {
      const workflow = readFileSync(".github/workflows/release.yml", "utf8");
      const guard = workflow
        .split("\n")
        .find(
          (line) =>
            line.includes(`"$${output}"`) && line.includes("last updated via the script API"),
        );
      expect(guard).toBeDefined();
      expect(
        validateProductionWorkflowSource(
          workflow.replace(guard, guard.replace(" && ", " || ")),
        ).join("\n"),
      ).toContain("cannot swallow an unrelated strict conflict");
      const retry = workflow
        .split("\n")
        .find(
          (line) => line.includes(`${output}=`) && line.includes("wrangler versions upload --cwd"),
        );
      expect(retry).toBeDefined();
      expect(
        validateProductionWorkflowSource(
          workflow.replace(retry, retry.replace("upload --cwd", "upload --strict --cwd")),
        ).join("\n"),
      ).toContain("retry without --strict");
      const wrongEnvironmentRetry = retry.replace(
        /--env (?:"\$worker_env"|app|mcp)/u,
        "--env public",
      );
      expect(
        validateProductionWorkflowSource(workflow.replace(retry, wrongEnvironmentRetry)).join("\n"),
      ).toContain("retry without --strict");
      expect(
        validateProductionWorkflowSource(
          workflow.replace(retry, retry.replace(`${output}=`, "other_output=")),
        ).join("\n"),
      ).toContain("retry without --strict");
      expect(
        validateProductionWorkflowSource(workflow.replace(guard, `# ${guard}`)).join("\n"),
      ).toContain("retry without --strict");
      const outsideArm = `${/^\s*/u.exec(guard)[0]}else\n${retry}`;
      expect(
        validateProductionWorkflowSource(workflow.replace(retry, outsideArm)).join("\n"),
      ).toContain("retry without --strict");
    },
  );

  it("rejects top-level concurrency that can replace an exact-SHA authority event", () => {
    const lossyQueue = productionWorkflow.replace(
      "jobs:",
      "concurrency:\n  group: release-main\n  cancel-in-progress: false\njobs:",
    );

    expect(validateProductionWorkflowSource(lossyQueue).join("\n")).toContain("discard");
  });

  it("rejects a commented-out creator followed by a successful no-op", () => {
    const disabled = productionWorkflow.replace(
      "        run: node scripts/ci/create-immutable-release.mjs",
      "        run: |\n          # node scripts/ci/create-immutable-release.mjs\n          true",
    );

    expect(validateProductionWorkflowSource(disabled).join("\n")).toContain(
      "create-immutable-release.mjs",
    );
  });

  it("rejects continue-on-error on an authority step", () => {
    const ignoredFailure = productionWorkflow.replace(
      "        id: release",
      "        id: release\n        continue-on-error: true",
    );

    expect(validateProductionWorkflowSource(ignoredFailure).join("\n")).toContain(
      "continue-on-error",
    );
  });

  it("rejects release inventory before immutable creation and readback", () => {
    const creation = `      - name: Create and read back the immutable GitHub release\n        id: release\n        run: node scripts/ci/create-immutable-release.mjs\n`;
    const inventory = `      - name: Append migration inventory to the GitHub Release\n        run: append-migration-inventory\n`;
    const reordered = productionWorkflow.replace(
      `${creation}${inventory}`,
      `${inventory}${creation}`,
    );

    expect(validateProductionWorkflowSource(reordered).join("\n")).toContain("must precede");
  });

  it("rejects checkout target drift away from workflow_run.head_sha", () => {
    const drifted = productionWorkflow.replace(
      "ref: ${{ github.event.workflow_run.head_sha }}",
      "ref: main",
    );

    expect(validateProductionWorkflowSource(drifted).join("\n")).toContain("workflow_run.head_sha");
  });

  it("rejects release-please action drift into immutable release creation", () => {
    const drifted = productionWorkflow.replace(
      "run: node scripts/ci/create-immutable-release.mjs",
      "uses: googleapis/release-please-action@immutable",
    );

    expect(validateProductionWorkflowSource(drifted).join("\n")).toContain(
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
    const drifted = productionWorkflow.replace(current, replacement);

    expect(validateProductionWorkflowSource(drifted)).not.toEqual([]);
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
      "          node scripts/ci/write-production-secret-files.mjs",
      "      - run: node scripts/ci/write-production-secret-files.mjs\n      - run: |",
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
    ["if: always()", "release_authorized"],
    ["environment: production", "release GitHub environment"],
    ["run: echo skipped", "verify-production-authority"],
    ["run: echo skipped", "ci-success job conclusion"],
    ["run: echo skipped", "pre-migration production snapshot rehearsal"],
    ["run: echo skipped", "prepare-production-config"],
    ["run: echo skipped", "write-production-secret-files"],
    ["run: echo skipped", "strict upload"],
    ["run: echo skipped", "app secret file"],
    ["run: echo skipped", "final deployment status"],
  ])("rejects a release workflow that loses the %s boundary", (replacement, expected) => {
    const mutations = {
      "environment: production": productionWorkflow.replace("environment: release", replacement),
      "if: always()": productionWorkflow.replace(
        "if: needs.immutable-release.outputs.release_authorized == 'true'",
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
        "verify-production-authority":
          "node scripts/ci/verify-production-authority.mjs --ci-success-conclusion success",
        "ci-success job conclusion": "--ci-success-conclusion",
        "pre-migration production snapshot rehearsal":
          'node scripts/ci/rehearse-migrations.mjs --sqlite "$RUNNER_TEMP/restore-proof.sqlite" --migrations-dir migrations',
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
