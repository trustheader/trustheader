/* global process */

import { execFileSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const verifierScript = path.join(repositoryRoot, "scripts/ci/verify-deployed-triggers.mjs");

describe("deployed trigger verification", () => {
  it("requires an explicit deployment environment before it reads credentials or configuration", () => {
    let error;
    try {
      execFileSync(process.execPath, [verifierScript, "--config", "/not-read.json"], {
        cwd: repositoryRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (executionError) {
      error = executionError;
    }

    expect(error.status).toBe(1);
    expect(error.stderr).toContain("deployment-environment");
    expect(error.stderr).not.toContain("CLOUDFLARE_API_TOKEN");
  });
});
