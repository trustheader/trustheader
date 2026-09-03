import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { verifyCloseoutEvidence } from "../../scripts/ops/verify-closeout.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = path.resolve("scripts/ops/verify-closeout.mjs");

const restoredTriggers = {
  app: ["0 12 * * *"],
  ingest: [],
  mcp: [],
  processor: ["0 12 * * *"],
  public: [],
  report_auth_dns: [],
  smtp_probe: [],
};

const expected = {
  expectedTriggers: restoredTriggers,
  deployedTriggers: restoredTriggers,
  expectedFixtureCounts: [
    { key: "fixture-domain", count: 0 },
    { key: "fixture-report", count: 0 },
  ],
  productionFixtureCounts: [
    { key: "fixture-domain", count: 0 },
    { key: "fixture-report", count: 0 },
  ],
};

describe("repository close-out evidence check", () => {
  it("accepts exact trigger and fixture-count sets deterministically", () => {
    const evidence = {
      ...expected,
      expectedFixtureCounts: [...expected.expectedFixtureCounts].reverse(),
      productionFixtureCounts: [...expected.productionFixtureCounts],
    };

    expect(verifyCloseoutEvidence(evidence)).toEqual({
      status: "ok",
      workerCount: 7,
      fixtureCount: 2,
    });
    expect(verifyCloseoutEvidence(evidence)).toEqual(verifyCloseoutEvidence(expected));
  });

  it("accepts synthetic evidence through the command-line interface", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "verify-closeout-"));
    const inputPath = path.join(directory, "evidence.json");

    try {
      await writeFile(inputPath, JSON.stringify(expected));
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [scriptPath, "--input", inputPath],
        { encoding: "utf8" },
      );

      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({
        status: "ok",
        workerCount: 7,
        fixtureCount: 2,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [
      { ...restoredTriggers, app: [] },
      "deployed trigger map does not match the expected trigger map",
    ],
    [
      { ...restoredTriggers, app: ["0 12 * * *", "* * * * *"] },
      "deployed trigger map does not match the expected trigger map",
    ],
  ])("rejects deployed trigger drift: %j", (deployedTriggers, message) => {
    expect(() => verifyCloseoutEvidence({ ...expected, deployedTriggers })).toThrow(message);
  });

  it.each([
    [
      [
        { key: "fixture-domain", count: 1 },
        { key: "fixture-report", count: 0 },
      ],
      "production fixture count does not match its expected terminal value",
    ],
    [
      [
        { key: "fixture-domain", count: 0 },
        { key: "fixture-report", count: 2 },
      ],
      "production fixture count does not match its expected terminal value",
    ],
    [[{ key: "fixture-domain", count: 0 }], "production fixture key set is incomplete"],
    [
      [
        { key: "fixture-domain", count: 0 },
        { key: "fixture-report", count: 0 },
        { key: "fixture-extra", count: 0 },
      ],
      "production fixture key set contains an unexpected key",
    ],
  ])("rejects non-terminal fixture counts or key drift: %j", (productionFixtureCounts, message) => {
    expect(() => verifyCloseoutEvidence({ ...expected, productionFixtureCounts })).toThrow(message);
  });

  it("never echoes fixture keys or trigger values in failures", () => {
    const sensitiveFixtureKey = "fixture-private-value";
    const sensitiveTrigger = "17 3 * * *";
    const failures = [];

    for (const evidence of [
      {
        ...expected,
        expectedTriggers: { ...restoredTriggers, app: [sensitiveTrigger] },
      },
      {
        ...expected,
        productionFixtureCounts: [
          { key: sensitiveFixtureKey, count: 1 },
          { key: "fixture-report", count: 0 },
        ],
      },
    ]) {
      try {
        verifyCloseoutEvidence(evidence);
      } catch (error) {
        failures.push(error);
      }
    }

    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).not.toContain(sensitiveFixtureKey);
      expect(failure.message).not.toContain(sensitiveTrigger);
    }
  });
});
