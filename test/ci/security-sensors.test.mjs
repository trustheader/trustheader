import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
const aggregateJobSource = source.match(/  ci-success:[\s\S]*$/u)?.[0];
if (!aggregateJobSource) throw new Error("CI aggregate job not found");
const script = source.match(/<<'JS'\n([\s\S]*?)\n\s+JS\s*$/u)?.[1];
if (!script) throw new Error("CI aggregate program not found");

function aggregate(overrides = {}) {
  const results = Object.fromEntries(
    ["gate", "actionlint"]
      .filter((name) => overrides[name] !== null)
      .map((name) => [name, { result: overrides[name] ?? "success" }]),
  );
  const output = [];
  const process = { env: { RESULTS: JSON.stringify(results) } };
  vm.runInNewContext(script, {
    process,
    console: { log: (line) => output.push(line), error: (line) => output.push(line) },
  });
  return { exitCode: process.exitCode ?? 0, output };
}

describe("CI sensor aggregate", () => {
  it("requires the gate and actionlint while logging inapplicable sensors as skipped", () => {
    const result = aggregate();
    expect(result.exitCode).toBe(0);
    expect(result.output).toHaveLength(5);
    expect(result.output).toEqual(
      expect.arrayContaining([
        expect.stringContaining("zizmor: inapplicable"),
        expect.stringContaining("dependency-review: inapplicable"),
        expect.stringContaining("scorecard: inapplicable"),
        expect.stringContaining("codeql: inapplicable"),
        expect.stringContaining("docker-security: inapplicable"),
      ]),
    );
    expect(result.output.every((line) => line.includes("skipped, not passed"))).toBe(true);
    expect(result.output.some((line) => line.includes("success"))).toBe(false);
  });

  it.each(["failure", "cancelled", "skipped"])("rejects an applicable result of %s", (result) => {
    expect(aggregate({ actionlint: result }).exitCode).toBe(1);
  });

  it("rejects an absent applicable job instead of treating it as passed", () => {
    const result = aggregate({ actionlint: null });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("actionlint: absent");
  });

  it("calls only the pinned actionlint reusable", () => {
    expect(source).toContain(
      "rknightion/.github/.github/workflows/actionlint.yml@4d749e93fb2ba8ae3d213c21686bc7ac204bb928 # v1.23.0",
    );
    expect(source).not.toMatch(
      /uses:\s*rknightion\/\.github\/\.github\/workflows\/(?:zizmor|dependency-review|scorecard|codeql|docker-security)\.yml@/u,
    );
  });

  it("installs Node before running the aggregate program", () => {
    expect(aggregateJobSource).toContain(
      "uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0",
    );
  });
});
