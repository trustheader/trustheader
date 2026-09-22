import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const restoreScript = join(repositoryRoot, "scripts/ops/restore.sh");

interface Harness {
  readonly directory: string;
  readonly log: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

function makeHarness(): Harness {
  const directory = mkdtempSync(join(tmpdir(), "dmarc-restore-test-"));
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const log = join(directory, "commands.log");
  const d1Export = join(directory, "backup.sql");
  const d1Verification = join(directory, "d1-verification.json");
  writeFileSync(d1Export, "CREATE TABLE restored (value TEXT);\n");
  writeFileSync(
    d1Verification,
    JSON.stringify({
      schema: [
        {
          type: "table",
          name: "restored",
          tbl_name: "restored",
          sql: "CREATE TABLE restored (value TEXT)",
        },
      ],
      tables: [{ name: "restored", rowCount: 1 }],
    }),
  );

  const wrangler = join(bin, "wrangler");
  writeFileSync(
    wrangler,
    `#!/bin/sh
printf 'wrangler %s\\n' "$*" >> "$RESTORE_TEST_LOG"
case "$*" in
  *"d1 info"*) printf '{"uuid":"%s"}\\n' "\${RESTORE_TEST_D1_UUID:-synthetic-d1}" ;;
  *"whoami"*) printf '%s\\n' '{"accounts":[{"id":"synthetic-account"}]}' ;;
  *"SELECT type, name, tbl_name, sql"*) printf '%s\\n' '[{"results":[{"type":"table","name":"restored","tbl_name":"restored","sql":"CREATE TABLE restored (value TEXT)"}]}]' ;;
  *"row_count FROM \\"restored\\""*) printf '[{"results":[{"row_count":%s}]}]\\n' "\${RESTORE_TEST_ROW_COUNT:-1}" ;;
  *"sqlite_schema"*) printf '[{"results":[{"object_count":%s}]}]\\n' "\${RESTORE_TEST_OBJECT_COUNT:-0}" ;;
  *"quick_check"*) printf '[{"results":[{"quick_check":"%s"}]}]\\n' "\${RESTORE_TEST_QUICK_CHECK:-ok}" ;;
  *"foreign_key_check"*)
    if [ -n "\${RESTORE_TEST_FOREIGN_KEY_RESULT:-}" ]; then
      printf '%s\\n' "$RESTORE_TEST_FOREIGN_KEY_RESULT"
    else
      printf '%s\\n' '[{"results":[]}]'
    fi
    ;;
  *"kv key list"*) printf '%s' "\${RESTORE_TEST_KV_LISTING:-[]}" ;;
  *"kv bulk get"*)
    if [ "\${RESTORE_TEST_KV_STALE_ONCE:-false}" = true ] && [ ! -f "$RESTORE_TEST_LOG.stale" ]; then
      touch "$RESTORE_TEST_LOG.stale"
      printf '%s\\n' '{}'
    else
      jq 'map({key: ., value: {value: "synthetic-dismissal"}}) | from_entries' "$4"
    fi
    ;;
esac
`,
  );
  chmodSync(wrangler, 0o755);

  const rclone = join(bin, "rclone");
  writeFileSync(
    rclone,
    `#!/bin/sh
printf 'rclone %s\\n' "$*" >> "$RESTORE_TEST_LOG"
case "$*" in
  *"config redacted"*) printf '[%s]\\ntype = s3\\nendpoint = %s\\n' "$3" "\${RESTORE_TEST_R2_ENDPOINT:-synthetic}" ;;
  *"lsf"*) printf '%s' "\${RESTORE_TEST_R2_LISTING:-}" ;;
esac
`,
  );
  chmodSync(rclone, 0o755);

  const sleep = join(bin, "sleep");
  writeFileSync(
    sleep,
    `#!/bin/sh
printf 'sleep %s\\n' "$*" >> "$RESTORE_TEST_LOG"
`,
  );
  chmodSync(sleep, 0o755);

  return {
    directory,
    log,
    args: [
      "--state-dir",
      join(directory, "state"),
      "--d1-database",
      "scratch-db",
      "--d1-export",
      d1Export,
      "--d1-verification",
      d1Verification,
      "--r2-source",
      "backup:archive",
      "--r2-target",
      "scratch:archive",
      "--r2-writer-fence",
      "isolated-target",
      "--durable-objects",
      "rebuild",
      "--config",
      join(repositoryRoot, "wrangler.jsonc"),
    ],
    env: {
      ...process.env,
      RESTORE_TEST_LOG: log,
      WRANGLER_BIN: wrangler,
      RCLONE_BIN: rclone,
      SLEEP_BIN: sleep,
    },
  };
}

function run(harness: Harness, extraArgs: readonly string[] = []) {
  return spawnSync("sh", [restoreScript, ...harness.args, ...extraArgs], {
    cwd: repositoryRoot,
    env: harness.env,
    encoding: "utf8",
  });
}

describe("restore orchestrator", () => {
  it("is a no-side-effect dry run by default and prints the exact confirmation token", () => {
    const harness = makeHarness();

    const result = run(harness);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target",
    );
    expect(() => readFileSync(harness.log, "utf8")).toThrow();
  });

  it("rejects an applying run unless the target confirmation exactly matches", () => {
    const harness = makeHarness();

    const result = run(harness, ["--apply", "--confirm", "wrong-target"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--confirm must exactly match");
    expect(() => readFileSync(harness.log, "utf8")).toThrow();
  });

  it("restores R2 before D1 and resumes without replaying completed stages", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";

    const first = run(harness, ["--apply", "--confirm", confirmation]);

    expect(first.status, first.stderr).toBe(0);
    const firstLog = readFileSync(harness.log, "utf8");
    expect(
      firstLog
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" ").slice(0, 3).join(" ")),
    ).toEqual([
      "wrangler d1 info",
      "wrangler whoami --json",
      "rclone config redacted",
      "rclone config redacted",
      "wrangler d1 execute",
      "rclone lsf scratch:archive",
      "rclone copy backup:archive",
      "rclone check backup:archive",
      "wrangler d1 execute",
      "wrangler d1 execute",
      "wrangler d1 execute",
      "wrangler d1 execute",
      "wrangler d1 execute",
      "wrangler d1 execute",
    ]);

    const second = run(harness, ["--apply", "--confirm", confirmation]);

    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("R2: already complete");
    expect(second.stdout).toContain("D1: already complete");
    expect(readFileSync(harness.log, "utf8")).toBe(
      `${firstLog}wrangler d1 info scratch-db --config ${join(repositoryRoot, "wrangler.jsonc")} --json\nwrangler whoami --json\nrclone config redacted backup\nrclone config redacted scratch\n`,
    );
  });

  it("rejects a non-empty D1 target before any remote write", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";

    const result = run(
      {
        ...harness,
        env: { ...harness.env, RESTORE_TEST_OBJECT_COUNT: "1" },
      },
      ["--apply", "--confirm", confirmation],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("D1 target is not empty");
    expect(readFileSync(harness.log, "utf8")).not.toContain("rclone copy");
    expect(readFileSync(harness.log, "utf8")).not.toContain("--file");
  });

  it("does not checkpoint D1 when a restored table count differs", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";

    const result = run(
      {
        ...harness,
        env: { ...harness.env, RESTORE_TEST_ROW_COUNT: "2" },
      },
      ["--apply", "--confirm", confirmation],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("D1 restored row count did not match");
    expect(() => readFileSync(join(harness.directory, "state", "d1-complete"), "utf8")).toThrow();
  });

  it("does not checkpoint D1 when restored rows violate a foreign key", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";

    const result = run(
      {
        ...harness,
        env: {
          ...harness.env,
          RESTORE_TEST_FOREIGN_KEY_RESULT:
            '[{"results":[{"table":"child","rowid":1,"parent":"parent","fkid":0}]}]',
        },
      },
      ["--apply", "--confirm", confirmation],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("D1 foreign key check failed");
    expect(() => readFileSync(join(harness.directory, "state", "d1-complete"), "utf8")).toThrow();
  });

  it("resumes verification without replaying a completed D1 import", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";

    const first = run(
      {
        ...harness,
        env: { ...harness.env, RESTORE_TEST_QUICK_CHECK: "not-ok" },
      },
      ["--apply", "--confirm", confirmation],
    );

    expect(first.status).toBe(1);
    expect(first.stderr).toContain("D1 quick check failed");
    expect(readFileSync(join(harness.directory, "state", "d1-import-complete"), "utf8")).toBe(
      "complete\n",
    );

    const second = run(harness, ["--apply", "--confirm", confirmation]);

    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("D1: import already complete; resuming verification");
    expect(readFileSync(harness.log, "utf8").match(/--file/g)).toHaveLength(1);
  });

  it("rejects a non-empty R2 target before copying any object", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";

    const result = run(
      {
        ...harness,
        env: { ...harness.env, RESTORE_TEST_R2_LISTING: "existing-object\n" },
      },
      ["--apply", "--confirm", confirmation],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("R2 target is not empty");
    expect(readFileSync(harness.log, "utf8")).toContain("rclone lsf scratch:archive");
    expect(readFileSync(harness.log, "utf8")).not.toContain("rclone copy");
  });

  it("restores and reads back only the durable KV prefix", () => {
    const harness = makeHarness();
    const kvBackup = join(harness.directory, "kv-put.json");
    writeFileSync(
      kvBackup,
      JSON.stringify(
        Array.from({ length: 101 }, (_, index) => ({
          key: `lookalike:dismissal:v1:synthetic-${String(index)}`,
          value: "synthetic-dismissal",
        })),
      ),
    );
    const withKv = {
      ...harness,
      args: [...harness.args, "--kv-namespace-id", "scratch-kv", "--kv-backup", kvBackup],
    };
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=scratch-kv;do=rebuild;fence=isolated-target";

    const result = run(withKv, ["--apply", "--confirm", confirmation]);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(harness.log, "utf8")).toContain("wrangler kv bulk put");
    expect(readFileSync(harness.log, "utf8").match(/wrangler kv bulk get/g)).toHaveLength(2);
  });

  it("retries a stale KV read-back within the bounded propagation window", () => {
    const harness = makeHarness();
    const kvBackup = join(harness.directory, "kv-put.json");
    writeFileSync(
      kvBackup,
      JSON.stringify([
        {
          key: "lookalike:dismissal:v1:synthetic",
          value: "synthetic-dismissal",
        },
      ]),
    );
    const withKv = {
      ...harness,
      args: [...harness.args, "--kv-namespace-id", "scratch-kv", "--kv-backup", kvBackup],
      env: { ...harness.env, RESTORE_TEST_KV_STALE_ONCE: "true" },
    };
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=scratch-kv;do=rebuild;fence=isolated-target";

    const result = run(withKv, ["--apply", "--confirm", confirmation]);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(harness.log, "utf8").match(/wrangler kv bulk get/g)).toHaveLength(2);
    expect(readFileSync(harness.log, "utf8")).toContain("sleep 1");
  });

  it("rejects KV records with unapproved fields before external commands", () => {
    const harness = makeHarness();
    const kvBackup = join(harness.directory, "kv-put.json");
    writeFileSync(
      kvBackup,
      JSON.stringify([
        {
          key: "lookalike:dismissal:v1:synthetic",
          value: "synthetic-dismissal",
          expiration: 1,
        },
      ]),
    );
    const withKv = {
      ...harness,
      args: [...harness.args, "--kv-namespace-id", "scratch-kv", "--kv-backup", kvBackup],
    };
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=scratch-kv;do=rebuild;fence=isolated-target";

    const result = run(withKv, ["--apply", "--confirm", confirmation]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unique lookalike dismissal key/value records only");
    expect(() => readFileSync(harness.log, "utf8")).toThrow();
  });

  it("rejects a populated durable KV prefix before any restore write", () => {
    const harness = makeHarness();
    const kvBackup = join(harness.directory, "kv-put.json");
    writeFileSync(
      kvBackup,
      JSON.stringify([
        {
          key: "lookalike:dismissal:v1:synthetic",
          value: "synthetic-dismissal",
        },
      ]),
    );
    const withKv = {
      ...harness,
      args: [...harness.args, "--kv-namespace-id", "scratch-kv", "--kv-backup", kvBackup],
      env: {
        ...harness.env,
        RESTORE_TEST_KV_LISTING: '[{"name":"lookalike:dismissal:v1:existing"}]',
      },
    };
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=scratch-kv;do=rebuild;fence=isolated-target";

    const result = run(withKv, ["--apply", "--confirm", confirmation]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("KV target durable prefix is not empty");
    expect(readFileSync(harness.log, "utf8")).toContain("wrangler kv key list");
    expect(readFileSync(harness.log, "utf8")).not.toContain("rclone copy");
    expect(readFileSync(harness.log, "utf8")).not.toContain("kv bulk put");
  });

  it("rejects checkpoint reuse when the resolved R2 configuration changes", () => {
    const harness = makeHarness();
    const confirmation =
      "d1=scratch-db;r2=scratch:archive;kv=skip;do=rebuild;fence=isolated-target";
    expect(run(harness, ["--apply", "--confirm", confirmation]).status).toBe(0);

    const resumed = run(
      {
        ...harness,
        env: { ...harness.env, RESTORE_TEST_R2_ENDPOINT: "different-target" },
      },
      ["--apply", "--confirm", confirmation],
    );

    expect(resumed.status).toBe(1);
    expect(resumed.stderr).toContain("different restore inputs or resolved targets");
  });
});
