import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { verifyClassMigrations } from "../../scripts/ci/verify-class-migrations.mjs";

const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");
const uploadStep = "      - name: Upload the five ordinary Workers without plain upload secrets";

function resolvedProductionConfig() {
  return {
    env: {
      app: {
        migrations: [
          { tag: "v1", new_sqlite_classes: ["AuthenticatedApiRateLimiter"] },
          { tag: "v2", new_sqlite_classes: ["MtaStsPublicationCoordinator"] },
        ],
      },
      ingest: {
        migrations: [
          { tag: "v1", new_sqlite_classes: ["InboundAdmissionState"] },
          { tag: "v2", new_sqlite_classes: ["PreQueueDurableInbox"] },
          { tag: "v3", new_sqlite_classes: ["InboundExtractionCounterState"] },
        ],
      },
      processor: {
        migrations: [{ tag: "v1", new_sqlite_classes: ["TenantCoordinator"] }],
      },
      public: {
        migrations: [
          { tag: "v1", new_sqlite_classes: ["ChatThreadState"] },
          { tag: "v2", new_sqlite_classes: ["ReleaseProofState"] },
        ],
      },
      smtp_probe: {
        migrations: [{ tag: "v1", new_sqlite_classes: ["SmtpProbeContainer"] }],
      },
    },
  };
}

describe("Durable Object class migration release guard", () => {
  it("accepts historical migrations plus the current explicitly deployed migrations", () => {
    expect(
      verifyClassMigrations({
        config: resolvedProductionConfig(),
        workflowSource: releaseWorkflow,
      }),
    ).toEqual({ migrationCount: 9, requiredDeployments: ["public:v2"] });
  });

  it("rejects public class deployment with production routes still declared", () => {
    const workflowSource = releaseWorkflow.replace(
      '"$RUNNER_TEMP/wrangler.bootstrap.json" --env public --tag',
      '"$RUNNER_TEMP/wrangler.production.json" --env public --tag',
    );
    expect(() =>
      verifyClassMigrations({ config: resolvedProductionConfig(), workflowSource }),
    ).toThrow(/public:v2 has no applying release step.*no-exposure bootstrap/u);
  });

  it("rejects a resolved migration with no explicit release deploy step", () => {
    const config = resolvedProductionConfig();
    config.env.ingest.migrations.push({ tag: "v4", new_sqlite_classes: ["FutureState"] });

    expect(() => verifyClassMigrations({ config, workflowSource: releaseWorkflow })).toThrow(
      'ingest:v4 has no applying release step; add "Apply Durable Object class migration ingest:v4"',
    );
  });

  it("rejects editing a historical migration under its already-applied tag", () => {
    const config = resolvedProductionConfig();
    config.env.ingest.migrations[2].new_sqlite_classes = ["ReplacementState"];

    expect(() => verifyClassMigrations({ config, workflowSource: releaseWorkflow })).toThrow(
      "ingest:v3 differs from the class migration already applied in production; preserve it and add a new migration tag.",
    );

    const appEdited = resolvedProductionConfig();
    appEdited.env.app.migrations[1].new_sqlite_classes = ["ReplacementCoordinator"];
    expect(() =>
      verifyClassMigrations({ config: appEdited, workflowSource: releaseWorkflow }),
    ).toThrow(
      "app:v2 differs from the class migration already applied in production; preserve it and add a new migration tag.",
    );
  });

  it("rejects leaving a stale historical class-migration deploy step before staged canary uploads", () => {
    const staleWorkflow = releaseWorkflow.replace(
      uploadStep,
      `      - name: Apply Durable Object class migration app:v2
        run: npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app --tag "$RELEASE_SHA" --secrets-file "$RUNNER_TEMP/app-secrets.json"
${uploadStep}`,
    );

    expect(() =>
      verifyClassMigrations({
        config: resolvedProductionConfig(),
        workflowSource: staleWorkflow,
      }),
    ).toThrow(/app:v2 is already applied in production.*remove/u);
  });

  it("accepts a new migration only with its named strict deploy before staged uploads", () => {
    const config = resolvedProductionConfig();
    config.env.ingest.migrations.push({ tag: "v4", new_sqlite_classes: ["FutureState"] });
    const workflowSource = releaseWorkflow.replace(
      uploadStep,
      `      - name: Apply Durable Object class migration ingest:v4
        run: npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env ingest --tag "$RELEASE_SHA"
${uploadStep}`,
    );

    expect(verifyClassMigrations({ config, workflowSource })).toEqual({
      migrationCount: 10,
      requiredDeployments: ["ingest:v4", "public:v2"],
    });
  });

  it.each([
    [
      "commented",
      '        # run: npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env ingest',
    ],
    [
      "dry run",
      '        run: npx wrangler deploy --dry-run --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env ingest',
    ],
    [
      "wrong config",
      '        run: npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.bootstrap.json" --env ingest',
    ],
    [
      "echoed command",
      '        run: echo \'npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env ingest --tag "$RELEASE_SHA"\'',
    ],
  ])("rejects a %s migration step", (_label, runLine) => {
    const config = resolvedProductionConfig();
    config.env.ingest.migrations.push({ tag: "v4", new_sqlite_classes: ["FutureState"] });
    const workflowSource = releaseWorkflow.replace(
      uploadStep,
      `      - name: Apply Durable Object class migration ingest:v4
${runLine}
${uploadStep}`,
    );

    expect(() => verifyClassMigrations({ config, workflowSource })).toThrow("ingest:v4");
  });

  it("rejects a conditional migration deployment", () => {
    const config = resolvedProductionConfig();
    config.env.ingest.migrations.push({ tag: "v4", new_sqlite_classes: ["FutureState"] });
    const workflowSource = releaseWorkflow.replace(
      uploadStep,
      `      - name: Apply Durable Object class migration ingest:v4
        if: success()
        run: npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env ingest --tag "$RELEASE_SHA"
${uploadStep}`,
    );

    expect(() => verifyClassMigrations({ config, workflowSource })).toThrow("ingest:v4");
  });

  it("rejects a conditional guard even when the applying step is present", () => {
    const config = resolvedProductionConfig();
    config.env.ingest.migrations.push({ tag: "v4", new_sqlite_classes: ["FutureState"] });
    const workflowSource = releaseWorkflow
      .replace(
        "      - name: Verify every Durable Object class migration has an explicit deploy step",
        "      - name: Verify every Durable Object class migration has an explicit deploy step\n        if: success()",
      )
      .replace(
        uploadStep,
        `      - name: Apply Durable Object class migration ingest:v4
        run: npx wrangler deploy --strict --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env ingest --tag "$RELEASE_SHA"
${uploadStep}`,
      );

    expect(() => verifyClassMigrations({ config, workflowSource })).toThrow("ingest:v4");
  });

  it("runs the guard against the prepared production configuration before any upload", () => {
    const guard = releaseWorkflow.indexOf(
      'node scripts/ci/verify-class-migrations.mjs --config "$RUNNER_TEMP/wrangler.production.json"',
    );
    const upload = releaseWorkflow.indexOf("npx wrangler versions upload");

    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(upload);
  });
});
