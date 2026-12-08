import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { expect, it } from "vitest";

it("requires the synthetic receipt gate before publishing final production success", () => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  const production = workflow.split("\n  production-deploy:\n")[1];
  const steps = production.split(/\n {6}- name: /u);
  const browser = steps.findIndex((step) =>
    step.startsWith("Prove read-only production browser smoke\n"),
  );
  const proof = steps.findIndex((step) =>
    step.startsWith("Confirm the released processor handled a synthetic public TLS report\n"),
  );
  const status = steps.findIndex((step) =>
    step.startsWith("Publish final-production-deployment-status only after every gate passes\n"),
  );
  expect(proof, "missing mandatory post-deploy synthetic receipt gate").toBeGreaterThan(browser);
  expect(browser).toBeGreaterThan(0);
  expect(status).toBe(proof + 1);
  expect(steps[proof]).toContain(
    'run: node scripts/ci/release-ingest-proof.mjs --config "$RUNNER_TEMP/wrangler.production.json"',
  );
  for (const step of [steps[proof], steps[status]]) {
    expect(step).not.toMatch(/^ {8}(?:if|continue-on-error):/mu);
  }
});

it("the release CLI exits non-zero after public HTTP 201 without a processor receipt", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "release-ingest-proof-"));
  try {
    const config = path.join(directory, "wrangler.production.json");
    copyFileSync("test/fixtures/release-ingest-proof/config.json", config);
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "./test/fixtures/release-ingest-proof/no-receipt.mjs",
        "scripts/ci/release-ingest-proof.mjs",
        "--config",
        config,
      ],
      {
        env: {
          HOME: directory,
          CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
          CLOUDFLARE_API_TOKEN: "synthetic-fixture-token",
          PUBLIC_BASE_URL: "https://proof.example.invalid",
          RELEASE_SHA: "a".repeat(40),
          GITHUB_RUN_ID: "101",
          GITHUB_RUN_ATTEMPT: "1",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 8_000,
      },
    );
    if (result.error) throw result.error;
    expect(result.signal).toBeNull();
    expect(result.stdout.trim().split("\n")).toEqual([
      "Synthetic fixture: public POST accepted (201)",
      "Synthetic fixture: receipt lookup returned no rows after acceptance",
    ]);
    expect(result.stderr.trim()).toBe(
      "Synthetic ingest was enqueued but no fresh processor receipt was confirmed",
    );
    expect(result.status, "missing receipt must fail the release CLI process").toBe(1);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 10_000);
