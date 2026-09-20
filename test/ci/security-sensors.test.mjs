import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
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
      "rknightion/.github/.github/workflows/actionlint.yml@81fc55183265da0b21e92e690f70d679b20ed822 # v1.21.0",
    );
    expect(source).not.toMatch(
      /uses:\s*rknightion\/\.github\/\.github\/workflows\/(?:zizmor|dependency-review|scorecard|codeql|docker-security)\.yml@/u,
    );
  });
});
