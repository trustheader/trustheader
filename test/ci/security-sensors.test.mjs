import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
const aggregateJobSource = source.match(/ {2}ci-success:[\s\S]*$/u)?.[0];
if (!aggregateJobSource) throw new Error("CI aggregate job not found");
const script = source.match(/<<'JS'\n([\s\S]*?)\n\s+JS\s*$/u)?.[1];
if (!script) throw new Error("CI aggregate program not found");

const pullRequestOnly = ["actionlint", "zizmor", "dependency-review"];
const pushOnly = ["codeql", "docker-security"];
// The acceptance-evidence check reads the pull request body, so it runs in pr-metadata.yml.
const metadataSource = readFileSync(".github/workflows/pr-metadata.yml", "utf8");

// A free plan gives these to public repositories only.
const publicOnly = ["dependency-review", "codeql", "docker-security"];

function aggregate(
  overrides = {},
  event = "pull_request",
  heavyOutput = "true",
  isPrivate = "false",
) {
  // Each event skips the other event's jobs, so that is their default there.
  const skipped = event === "pull_request" ? pushOnly : pullRequestOnly;
  const results = Object.fromEntries(
    ["changes", "static", "heavy", ...pullRequestOnly, ...pushOnly]
      .filter((name) => overrides[name] !== null)
      .map((name) => [
        name,
        {
          result: overrides[name] ?? (skipped.includes(name) ? "skipped" : "success"),
          ...(name === "changes" ? { outputs: { heavy: heavyOutput } } : {}),
        },
      ]),
  );
  const output = [];
  const process = { env: { RESULTS: JSON.stringify(results), EVENT: event, PRIVATE: isPrivate } };
  vm.runInNewContext(script, {
    process,
    console: { log: (line) => output.push(line), error: (line) => output.push(line) },
  });
  return { exitCode: process.exitCode ?? 0, output };
}

// Renovate bumps this whole string (see renovate.json), so keep it in one piece.
const sharedWorkflowPin =
  "rknightion/.github/.github/workflows/ac-evidence.yml@28aeb18a5e015f3a2df873d98bcd2e79659a0ee4 # v1.65.3";

describe("CI sensor aggregate", () => {
  it("requires the gate and names the one sensor it does not count", () => {
    for (const event of ["pull_request", "push"]) {
      expect(aggregate({}, event)).toEqual({
        exitCode: 0,
        output: ["scorecard: scheduled only; not counted for this commit"],
      });
    }
  });

  it.each(["failure", "cancelled", "skipped"])("rejects an applicable result of %s", (result) => {
    expect(aggregate({ actionlint: result }).exitCode).toBe(1);
  });

  it("waits for every job it judges", () => {
    const needs = /needs: \[([^\]]+)\]/u.exec(aggregateJobSource)?.[1].split(", ");
    expect(needs?.toSorted()).toEqual(
      ["changes", "static", "heavy", ...pullRequestOnly, ...pushOnly].toSorted(),
    );
  });

  it("runs actionlint on pull requests only", () => {
    expect(source).toMatch(/ {2}actionlint:\n {4}if: github\.event_name == 'pull_request'/u);
  });

  it("rejects an absent applicable job instead of treating it as passed", () => {
    const result = aggregate({ actionlint: null });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("actionlint: absent");
  });

  it("runs operational alert queries in the required heavy job", () => {
    const heavyJobSource = /^ {2}heavy:\n(?: {4}[^\n]*\n|\n)*/mu.exec(source)?.[0];
    expect(heavyJobSource, "heavy job must run just test-operational-alert-queries").toMatch(
      /^ {6}(?:- | {2})run: just test-operational-alert-queries(?: <\/dev\/null)?$/mu,
    );
    expect(aggregate({ heavy: "failure" }).exitCode).toBe(1);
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

  it("requires the push-only jobs to pass on a push and be skipped on a pull request", () => {
    for (const name of pushOnly) {
      expect(source).toMatch(
        new RegExp(
          ` {2}${name}:\\n {4}if: github\\.event_name == 'push' && !github\\.event\\.repository\\.private\\n`,
          "u",
        ),
      );
      for (const result of ["skipped", "failure", "cancelled", null]) {
        expect(aggregate({ [name]: result }, "push").exitCode).toBe(1);
      }
      expect(aggregate({ [name]: "success" }, "pull_request").exitCode).toBe(1);
    }
  });

  it("reports the public-only sensors as skipped, never passed, in a private repository", () => {
    const skipped = Object.fromEntries(publicOnly.map((name) => [name, "skipped"]));
    for (const event of ["pull_request", "push"]) {
      const result = aggregate(skipped, event, "true", "true");
      expect(result.exitCode).toBe(0);
      for (const name of publicOnly) {
        expect(result.output).toContain(
          `${name}: not available to a private repository; skipped, not passed`,
        );
      }
      // The same results do not pass once the repository is public, or if the flag is missing.
      expect(aggregate(skipped, event, "true", "false").exitCode).toBe(1);
      expect(aggregate(skipped, event, "true", "").exitCode).toBe(1);
      expect(aggregate({ ...skipped, zizmor: "failure" }, event, "true", "true").exitCode).toBe(1);
    }
  });

  it("calls the pinned shared sensors, with scorecard on its own schedule", () => {
    const pin = sharedWorkflowPin.slice(sharedWorkflowPin.indexOf("@"));
    const reusable = (name) => `rknightion/.github/.github/workflows/${name}.yml${pin}`;
    for (const name of [...pullRequestOnly, ...pushOnly]) {
      expect(source).toContain(reusable(name));
    }
    const scorecard = readFileSync(".github/workflows/scorecard.yml", "utf8");
    expect(scorecard).toContain(reusable("scorecard"));
    expect(scorecard).toMatch(/^on:\n {2}schedule:/mu);
    expect(source).not.toContain("workflows/scorecard.yml@");
  });

  it("keeps the acceptance-evidence check in pr-metadata.yml", () => {
    expect(source).not.toContain("workflows/ac-evidence.yml@");
    expect(metadataSource).toContain(sharedWorkflowPin);
    // Only opened, reopened and synchronize start a run, so a body edit costs nothing.
    for (const workflow of [source, metadataSource]) {
      expect(workflow).toMatch(/types: \[opened, reopened, synchronize\]/u);
    }
  });

  it("gives a pull request no secret and no write token beyond its own comments", () => {
    for (const workflow of [source, metadataSource]) {
      expect(workflow).not.toContain("pull_request_target");
      expect(workflow).not.toMatch(/\bsecrets\b/u);
      expect(workflow).not.toMatch(/(?:contents|id-token|actions|packages): write/u);
    }
  });

  it("installs Node before running the aggregate program", () => {
    expect(aggregateJobSource).toContain(
      "uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
    );
  });
});
