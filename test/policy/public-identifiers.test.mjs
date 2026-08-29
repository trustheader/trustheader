/* global process */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createBaseline,
  identifierFingerprint,
  scanDecodedContent,
  scanRepository,
} from "../../scripts/policy/public-identifiers.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const identifierCheck = path.join(repositoryRoot, "scripts/policy/public-identifiers.mjs");
const temporaryRoots = [];

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function createRepository() {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-identifiers-"));
  temporaryRoots.push(root);
  git(root, ["init", "--initial-branch=main"]);
  git(root, ["config", "user.email", "policy@example.invalid"]);
  git(root, ["config", "user.name", "Policy test"]);
  writeFileSync(
    path.join(root, "tracked.json"),
    JSON.stringify({ report: "mailto:history@sweep-synthetic-customer.invalid" }),
  );
  writeFileSync(path.join(root, "identifier.json"), JSON.stringify({ account_id: "a".repeat(32) }));
  git(root, ["add", "tracked.json", "identifier.json"]);
  git(root, ["commit", "-m", "domain: sweep-synthetic-customer.invalid"]);
  return root;
}

function emptyBaseline() {
  return { schemaVersion: 1, history: [], commits: [], current: [] };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("public identifier policy", () => {
  it("finds identifiers after JSON decoding without returning their value", () => {
    const findings = scanDecodedContent(
      Buffer.from('{"report":"mailto:escaped@sweep\\u002dsynthetic\\u002dcustomer.invalid"}'),
      { includeFictional: true },
    );

    expect(findings).toContainEqual({
      identifierClass: "report-address",
      fingerprint: identifierFingerprint(
        "report-address",
        "escaped@sweep-synthetic-customer.invalid",
      ),
    });
    expect(JSON.stringify(findings)).not.toContain("escaped@sweep-synthetic-customer.invalid");
  });

  it("covers reachable history, commit messages, and the current working overlay", async () => {
    const root = createRepository();
    writeFileSync(
      path.join(root, "overlay.json"),
      JSON.stringify({ hostname: "overlay-sweep-synthetic-customer.invalid" }),
    );

    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(result.coverage.historyBlobs).toBeGreaterThanOrEqual(1);
    expect(result.coverage.commitMessages).toBeGreaterThanOrEqual(1);
    expect(result.coverage.headPaths).toBeGreaterThanOrEqual(1);
    expect(result.coverage.currentPaths).toBeGreaterThanOrEqual(2);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: "history", identifierClass: "report-address" }),
        expect.objectContaining({ scope: "commit", identifierClass: "domain-or-hostname" }),
        expect.objectContaining({ scope: "current", path: "overlay.json" }),
      ]),
    );
  });

  it("omits tracked paths deleted from the working overlay", async () => {
    const root = createRepository();
    git(root, ["rm", "identifier.json"]);

    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(result.coverage.currentPaths).toBe(1);
    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ scope: "current", path: "identifier.json" }),
    );
  });

  it("allows only the exact historical objects and fails an overlay reintroduction", async () => {
    const root = createRepository();
    const firstPass = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    const baseline = createBaseline(firstPass.proposed);
    writeFileSync(path.join(root, "baseline.json"), `${JSON.stringify(baseline)}\n`);

    expect((await scanRepository(root, { baseline, includeFictional: true })).findings).toEqual([]);
    writeFileSync(
      path.join(root, "reintroduced.txt"),
      "mailto:history@sweep-synthetic-customer.invalid\n",
    );
    const result = await scanRepository(root, { baseline, includeFictional: true });
    const output = JSON.stringify(result.findings);

    expect(result.findings).toContainEqual(
      expect.objectContaining({ scope: "current", path: "reintroduced.txt" }),
    );
    expect(output).not.toContain("history@sweep-synthetic-customer.invalid");
  });

  it("keeps CLI failures shape-only", () => {
    const root = createRepository();
    writeFileSync(path.join(root, "baseline.json"), JSON.stringify(emptyBaseline()));
    let output = "";
    try {
      execFileSync(
        process.execPath,
        [identifierCheck, "--root", root, "--baseline", "baseline.json"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      output = error.stderr;
    }

    expect(output).toContain("account-id");
    expect(output).not.toContain("a".repeat(32));
  });
});
