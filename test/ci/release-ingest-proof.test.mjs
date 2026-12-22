import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { expect, it } from "vitest";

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
