import { describe, expect, it } from "vitest";

import {
  validateProductionDeployCommand,
  validateProductionDeployInvocations,
} from "../../scripts/policy/production-deploy.mjs";

const repositoryRoot = new URL("../..", import.meta.url).pathname.replace(/\/$/u, "");

describe("production deployment configuration policy", () => {
  it("accepts the canonical neutral-cwd repository configuration invocation", () => {
    expect(
      validateProductionDeployCommand(
        'npx wrangler deploy --dry-run --cwd /tmp --config "$repo_root/wrangler.jsonc" --env app',
      ),
    ).toEqual([]);
  });

  it("accepts the CI scratch directory and its absolute resolved configuration", () => {
    expect(
      validateProductionDeployCommand(
        'npx wrangler versions deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.resolved.json" --env app --version-id "$version_id" --percentage 100 --yes',
      ),
    ).toEqual([]);
  });

  it.each([
    "wrangler.migrate.resolved.json",
    "wrangler.dry-run.resolved.json",
    "wrangler.production.json",
    "wrangler.bootstrap.json",
  ])("accepts an isolated CI scratch configuration %s", (fileName) => {
    expect(
      validateProductionDeployCommand(
        `npx wrangler deploy --dry-run --cwd /tmp --config "$RUNNER_TEMP/${fileName}" --env app`,
      ),
    ).toEqual([]);
  });

  it("accepts the CI trigger deployment with the resolved production configuration", () => {
    expect(
      validateProductionDeployCommand(
        'npx wrangler triggers deploy --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env app',
      ),
    ).toEqual([]);
  });

  it.each([
    "npx wrangler deploy --config wrangler.jsonc --env app",
    'npx wrangler deploy --cwd "$PWD" --config "$PWD/wrangler.jsonc" --env app',
    "npx wrangler deploy --cwd /tmp --config wrangler.jsonc --env app",
    "npx wrangler deploy --cwd /tmp --config .wrangler/deploy/config.json --env app",
    "npx wrangler deploy --cwd /tmp --env app",
  ])("rejects an unsafe production invocation: %s", (command) => {
    expect(validateProductionDeployCommand(command)).not.toEqual([]);
  });

  it("rejects duplicate path flags whose effective value cannot be reviewed statically", () => {
    expect(
      validateProductionDeployCommand(
        'npx wrangler deploy --cwd /tmp --cwd "$PWD" --config "$repo_root/wrangler.jsonc" --env app',
      )[0],
    ).toContain("must declare exactly one --cwd value");
  });

  it("accepts every checked-in production deploy and remote migration invocation", async () => {
    await expect(validateProductionDeployInvocations(repositoryRoot)).resolves.toEqual([]);
  });
});
