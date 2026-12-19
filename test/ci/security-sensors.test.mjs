import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
const aggregateJobSource = source.match(/  ci-success:[\s\S]*$/u)?.[0];
if (!aggregateJobSource) throw new Error("CI aggregate job not found");
const script = source.match(/<<'JS'\n([\s\S]*?)\n\s+JS\s*$/u)?.[1];
if (!script) throw new Error("CI aggregate program not found");

// actionlint and zizmor are jobs that run on pull requests only; the backlog freeze is a step of
// ci-success (its outcome arrives as FREEZE), with the same pass-on-PR, skipped-elsewhere rule.
const pullRequestOnly = ["actionlint", "zizmor"];
// The acceptance-evidence check reads the pull request body, so it runs in pr-metadata.yml.
const metadataSource = readFileSync(".github/workflows/pr-metadata.yml", "utf8");

function aggregate(overrides = {}, event = "pull_request", heavyOutput = "true") {
  // Off a pull request the pull-request-only jobs are skipped, so that is their default there.
  const offPullRequest = event !== "pull_request";
  const results = Object.fromEntries(
    ["changes", "static", "heavy", ...pullRequestOnly]
      .filter((name) => overrides[name] !== null)
      .map((name) => [
        name,
        {
          result:
            overrides[name] ??
            (offPullRequest && pullRequestOnly.includes(name) ? "skipped" : "success"),
          ...(name === "changes" ? { outputs: { heavy: heavyOutput } } : {}),
        },
      ]),
  );
  const output = [];
  const freeze = overrides.freeze ?? (offPullRequest ? "skipped" : "success");
  const process = { env: { RESULTS: JSON.stringify(results), EVENT: event, FREEZE: freeze } };
  vm.runInNewContext(script, {
    process,
    console: { log: (line) => output.push(line), error: (line) => output.push(line) },
  });
  return { exitCode: process.exitCode ?? 0, output };
}

describe("CI sensor aggregate", () => {
  it("requires the gate while logging inapplicable sensors as skipped", () => {
    const result = aggregate();
    expect(result.exitCode).toBe(0);
    expect(result.output).toHaveLength(4);
    expect(result.output).toEqual(
      expect.arrayContaining([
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

  it("folds the backlog freeze into the aggregate as a step outcome, not a job", () => {
    expect(source).not.toMatch(/^ {2}backlog-freeze:/mu);
    expect(aggregateJobSource).toContain("id: backlog-freeze");
    expect(aggregateJobSource).toContain("FREEZE: ${{ steps.backlog-freeze.outcome }}");
    expect(aggregateJobSource).not.toMatch(/needs: \[[^\]]*backlog-freeze/u);
    for (const outcome of ["failure", "cancelled", "skipped"]) {
      expect(aggregate({ freeze: outcome }, "pull_request").exitCode).toBe(1);
    }
    expect(aggregate({ freeze: undefined }, "pull_request").exitCode).toBe(0);
    expect(aggregate({ freeze: "success" }, "push").exitCode).toBe(1);
    expect(aggregate({ freeze: "skipped" }, "push").exitCode).toBe(0);
  });

  it("runs actionlint on pull requests only", () => {
    expect(source).toMatch(/ {2}actionlint:\n {4}if: github\.event_name == 'pull_request'/u);
  });

  it("rejects an absent applicable job instead of treating it as passed", () => {
    const result = aggregate({ actionlint: null });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("actionlint: absent");
  });

  it("allows heavy to skip only on docs-only pull requests and fails closed otherwise", () => {
    expect(aggregate({ heavy: "skipped" }, "pull_request", "false").exitCode).toBe(0);
    expect(aggregate({ heavy: "success" }, "pull_request", "false").exitCode).toBe(1);
    expect(aggregate({ heavy: "skipped" }, "pull_request", "true").exitCode).toBe(1);
    expect(aggregate({ heavy: "skipped" }, "push", "false").exitCode).toBe(1);
  });

  it("requires the pull-request-only jobs to pass on a pull request and be skipped elsewhere", () => {
    expect(aggregate({}, "pull_request").exitCode).toBe(0);
    expect(aggregate({}, "push").exitCode).toBe(0);
    for (const name of pullRequestOnly) {
      expect(aggregate({ [name]: "skipped" }, "pull_request").exitCode).toBe(1);
      expect(aggregate({ [name]: "failure" }, "pull_request").exitCode).toBe(1);
      expect(aggregate({ [name]: "success" }, "push").exitCode).toBe(1);
      expect(aggregate({ [name]: null }, "pull_request").exitCode).toBe(1);
    }
  });

  it("calls only the pinned actionlint and zizmor reusables, with ac-evidence in pr-metadata.yml", () => {
    expect(source).toContain(
      "rknightion/.github/.github/workflows/actionlint.yml@328084f2c0f92919a1fb4216dd2423fe2cf05842 # v1.52.0",
    );
    expect(source).toContain(
      "rknightion/.github/.github/workflows/zizmor.yml@328084f2c0f92919a1fb4216dd2423fe2cf05842 # v1.52.0",
    );
    expect(source).not.toContain("workflows/ac-evidence.yml@");
    expect(source).not.toMatch(/types: \[[^\]]*\bedited\b/u);
    expect(metadataSource).toContain(
      "rknightion/.github/.github/workflows/ac-evidence.yml@328084f2c0f92919a1fb4216dd2423fe2cf05842 # v1.52.0",
    );
    // Rob dropped `edited` and `ready_for_review`: only opened, reopened, synchronize trigger CI/metadata.
    expect(source).not.toMatch(/types: \[[^\]]*\bready_for_review\b/u);
    expect(metadataSource).not.toMatch(/types: \[[^\]]*\bedited\b/u);
    expect(metadataSource).toMatch(/types: \[opened, reopened, synchronize\]/u);
    expect(source).not.toMatch(
      /uses:\s*rknightion\/\.github\/\.github\/workflows\/(?:dependency-review|scorecard|codeql|docker-security)\.yml@/u,
    );
  });

  it("installs Node before running the aggregate program", () => {
    expect(aggregateJobSource).toContain(
      "uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
    );
  });
});
