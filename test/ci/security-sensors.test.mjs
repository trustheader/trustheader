import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
const staticJobSource = /^ {2}static:\n(?: {4}[^\n]*\n|\n)*/mu.exec(source)?.[0] ?? "";
const heavyJobSource = /^ {2}heavy:\n(?: {4}[^\n]*\n|\n)*/mu.exec(source)?.[0] ?? "";
const composeAcceptanceJobSource =
  /^ {2}compose-acceptance:\n(?: {4}[^\n]*\n|\n)*/mu.exec(source)?.[0] ?? "";
const composeArm64JobSource = /^ {2}compose-arm64:\n(?: {4}[^\n]*\n|\n)*/mu.exec(source)?.[0] ?? "";
const aggregateJobSource = source.match(/ {2}ci-success:[\s\S]*$/u)?.[0];
if (!aggregateJobSource) throw new Error("CI aggregate job not found");
const script = source.match(/<<'JS'\n([\s\S]*?)\n\s+JS\s*$/u)?.[1];
if (!script) throw new Error("CI aggregate program not found");

const heavyJobs = ["heavy", "compose-acceptance", "compose-arm64"];
const pullRequestOnly = ["actionlint", "zizmor", "dependency-review"];
const pushOnly = ["codeql", "docker-security"];
// The acceptance-evidence check reads the pull request body, so it runs in pr-metadata.yml.
const metadataSource = readFileSync(".github/workflows/pr-metadata.yml", "utf8");

function aggregate(
  overrides = {},
  event = "pull_request",
  heavyOutput = "true",
  isPrivate = "false",
) {
  // Each event skips the other event's jobs, so that is their default there.
  const skipped = event === "pull_request" ? pushOnly : pullRequestOnly;
  const results = Object.fromEntries(
    ["changes", "static", ...heavyJobs, ...pullRequestOnly, ...pushOnly]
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
  "rknightion/.github/.github/workflows/ac-evidence.yml@5219cef42be4ef05913f17b3a601b6abf7e1f003 # v1.69.13";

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
      ["changes", "static", ...heavyJobs, ...pullRequestOnly, ...pushOnly].toSorted(),
    );
  });

  it("runs Compose acceptance on amd64 and builds the arm64 Compose image in CI", () => {
    expect(composeAcceptanceJobSource).toMatch(/^ {4}runs-on: ubuntu-latest$/mu);
    expect(composeAcceptanceJobSource).toMatch(
      /^ {6}(?:- | {2})run: just compose-acceptance(?: <\/dev\/null)?$/mu,
    );
    expect(composeArm64JobSource).toMatch(/^ {4}runs-on: ubuntu-26\.04-arm$/mu);
    expect(composeArm64JobSource).toContain("deploy/compose/Dockerfile");
    expect(aggregate({ "compose-acceptance": "failure" }).exitCode).toBe(1);
    expect(aggregate({ "compose-arm64": "failure" }).exitCode).toBe(1);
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
    expect(heavyJobSource, "heavy job must run just test-operational-alert-queries").toMatch(
      /^ {6}(?:- | {2})run: just test-operational-alert-queries(?: <\/dev\/null)?$/mu,
    );
    expect(aggregate({ heavy: "failure" }).exitCode).toBe(1);
  });

  it.each([
    ["Install component-browser test runtime", 7],
    ["Install RFC schema validator and restore-boundary test tools", 5],
  ])("bounds and retries %s, then reports a persistent install failure", (name, minutes) => {
    const step = heavyJobSource.split(`      - name: ${name}\n`)[1]?.split("\n      - ")[0] ?? "";
    expect(step, "install step needs its own timeout").toContain(
      `        timeout-minutes: ${minutes}\n`,
    );
    const run = step.match(/^ {8}run: \|\n((?: {10}[^\n]*\n?)*)/mu)?.[1];
    expect(run, "install step must have a shell body").toBeTruthy();
    const browser = name === "Install component-browser test runtime";
    const scenarios = browser ? ["recover", "persist", "mixed"] : ["recover", "persist"];
    for (const scenario of scenarios) {
      // Fake the install boundary so neither runner state nor the network is touched.
      const result = spawnSync(
        "bash",
        [
          "-eo",
          "pipefail",
          "-c",
          `attempt=0
          locked=0
          budget=0
          SECONDS=0
          npx() { return 43; }
          apt-get() { return 43; }
          sudo() { elevated=1 "$@"; }
          timeout() {
            [[ "$1" =~ ^--kill-after=([1-9][0-9]*)s$ ]] || return 42
            local grace=\${BASH_REMATCH[1]}
            [[ "$2" =~ ^([1-9][0-9]*)([ms])$ ]] || return 42
            local duration=\${BASH_REMATCH[1]}
            if [[ "\${BASH_REMATCH[2]}" == m ]]; then duration=$((duration * 60)); fi
            if [[ "$3 $4 $5 $6" == 'npx playwright install chromium' ]]; then
              [[ "\${elevated:-0}" == 0 ]] || return 43
              echo 'download Chromium'
              if [[ '${scenario}' == mixed ]]; then
                if (( attempt == 1 )); then
                  SECONDS=$((SECONDS + duration + grace))
                  return 124
                fi
                (( duration >= 15 )) || return 42
                SECONDS=$((SECONDS + 15))
                if (( SECONDS >= ${minutes * 60} )); then
                  echo 'mixed install retry exceeded the step limit' >&2
                  return 42
                fi
              fi
              return 0
            fi
            budget=$((budget + duration + grace))
            (( budget < ${minutes * 60} )) || return 42
            attempt=$((attempt + 1))
            echo "attempt $attempt"
            if (( locked )); then
              echo 'retry found dpkg lock still held' >&2
              return 100
            fi
            if [[ '${scenario}' == mixed ]]; then
              # Dependencies eventually install, but leave little time for the download.
              (( duration >= 160 )) || return 42
              SECONDS=$((SECONDS + 160))
            elif (( attempt == 1 )) || [[ '${scenario}' == persist ]]; then
              # An unprivileged timeout cannot end the root lock holder.
              if [[ "\${elevated:-0}" == 0 ]]; then locked=1; fi
              return 124
            fi
          }
          ${run}`,
        ],
        { encoding: "utf8", timeout: 5_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.stderr.trim(), scenario).toBe("");
      const attempts = ["attempt 1", "attempt 2"];
      if (scenario === "mixed") attempts.splice(1, 0, "download Chromium");
      if (browser && scenario !== "persist") attempts.push("download Chromium");
      expect(result.stdout.trim(), scenario).toBe(attempts.join("\n"));
      expect(result.status, scenario).toBe(scenario === "persist" ? 124 : 0);
    }
  });

  it("allows heavy to skip only on docs-only pull requests and fails closed otherwise", () => {
    const allHeavySkipped = Object.fromEntries(heavyJobs.map((name) => [name, "skipped"]));
    expect(aggregate(allHeavySkipped, "pull_request", "false").exitCode).toBe(0);
    expect(aggregate({ heavy: "success" }, "pull_request", "false").exitCode).toBe(1);
    expect(aggregate({ heavy: "skipped" }, "pull_request", "true").exitCode).toBe(1);
    expect(aggregate({ "compose-acceptance": "skipped" }, "pull_request", "true").exitCode).toBe(1);
    expect(aggregate({ "compose-arm64": "skipped" }, "pull_request", "true").exitCode).toBe(1);
    expect(aggregate(allHeavySkipped, "push", "false").exitCode).toBe(1);
  });

  it("runs docs contracts even when a docs-only pull request skips the heavy job", () => {
    const allHeavySkipped = Object.fromEntries(heavyJobs.map((name) => [name, "skipped"]));
    expect(staticJobSource, "static job must run the docs contract recipe").toMatch(
      /^ {6}(?:- | {2})run: just test-doc-contracts(?: <\/dev\/null)?$/mu,
    );
    expect(aggregate({ ...allHeavySkipped, static: "failure" }, "pull_request", "false")).toEqual({
      exitCode: 1,
      output: [
        "scorecard: scheduled only; not counted for this commit",
        "static: failure (wanted success)",
      ],
    });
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
        new RegExp(` {2}${name}:\\n {4}if: github\\.event_name == 'push'\\n`, "u"),
      );
      for (const result of ["skipped", "failure", "cancelled", null]) {
        expect(aggregate({ [name]: result }, "push").exitCode).toBe(1);
      }
      expect(aggregate({ [name]: "success" }, "pull_request").exitCode).toBe(1);
    }
  });

  it("rejects skipped sensors even with the former private-repository flag", () => {
    const skipped = Object.fromEntries(
      ["dependency-review", ...pushOnly].map((name) => [name, "skipped"]),
    );
    for (const event of ["pull_request", "push"]) {
      const result = aggregate(skipped, event, "true", "true");
      expect(result.exitCode, `${event} with skipped sensors`).toBe(1);
      for (const name of event === "pull_request" ? ["dependency-review"] : pushOnly) {
        expect(result.output).toContain(`${name}: skipped (wanted success)`);
      }
    }
  });

  it("runs dependency review on pull requests regardless of repository visibility", () => {
    expect(source).toMatch(
      / {2}dependency-review:\n {4}if: github\.event_name == 'pull_request'\n/u,
    );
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
