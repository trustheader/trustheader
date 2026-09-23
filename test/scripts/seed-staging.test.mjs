import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  defaultRun,
  ensureDomain,
  ensureExport,
  seedStaging,
} from "../../scripts/ci/seed-staging.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = readFileSync(join(root, "test/fixtures/dx/seed.sql"), "utf8");
const staging = {
  env: {
    processor: {
      name: "dmarc-reporties-processor",
      d1_databases: [{ binding: "DB", database_name: "dmarc-reporties" }],
    },
  },
};
const options = {
  "--deployment-environment": "staging",
  "--config": "config.json",
  "--cwd": "/tmp",
  "--fixture": "fixture.sql",
};
const environment = {
  E2E_BASE_URL: "https://seed.example.invalid/",
  CF_ACCESS_CLIENT_ID: "synthetic",
  CF_ACCESS_CLIENT_SECRET: "synthetic",
  SEED_MONITORED_DOMAIN: "monitored.example.invalid",
};

function readFile(config) {
  return async (path) => (path === "config.json" ? JSON.stringify(config) : fixture);
}

function database() {
  const db = new DatabaseSync(":memory:");
  for (const migration of readdirSync(join(root, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(join(root, "migrations", migration), "utf8"));
  }
  return db;
}

function sqliteRunner(db) {
  const calls = [];
  return {
    calls,
    run: async (args) => {
      calls.push(args);
      const command = args.indexOf("--command");
      if (command !== -1) return JSON.stringify([{ results: db.prepare(args[command + 1]).all() }]);
      if (args.includes("--file")) {
        const results = [];
        let statement = "";
        for (const line of fixture.split("\n")) {
          statement += `${line}\n`;
          if (!line.trimEnd().endsWith(";")) continue;
          const sql = statement
            .split("\n")
            .filter((part) => !part.trimStart().startsWith("--"))
            .join("\n")
            .trim();
          results.push({ results: sql.startsWith("SELECT") ? db.prepare(sql).all() : [] });
          if (!sql.startsWith("SELECT")) db.exec(sql);
          statement = "";
        }
        expect(statement.trim()).toBe("");
        return JSON.stringify(results);
      }
      throw new Error("unexpected wrangler call");
    },
  };
}

function productFetch() {
  const calls = [];
  return {
    calls,
    fetch: async (url, request) => {
      calls.push([new URL(url).pathname, request.method]);
      const path = new URL(url).pathname;
      const data =
        path === "/api/v1/domains"
          ? { domains: [{ domain: environment.SEED_MONITORED_DOMAIN, isActive: true }] }
          : path === "/api/v1/scheduled-exports"
            ? { schedules: [{ scheduleId: "synthetic-schedule" }] }
            : { artifacts: [{ artifactId: "synthetic-artifact" }] };
      return { ok: true, json: async () => ({ data }) };
    },
  };
}

describe("staging corpus seed", () => {
  it("runs the Wrangler child with XDG cleared, logging disabled and closed stdin", async () => {
    const program = `
      let bytes = 0;
      for await (const part of process.stdin) bytes += part.length;
      process.stdout.write(JSON.stringify({
        xdg: ['XDG_CONFIG_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','XDG_DATA_HOME'].map((key) => process.env[key] ?? null),
        logs: process.env.WRANGLER_WRITE_LOGS,
        metrics: process.env.WRANGLER_SEND_METRICS,
        bytes,
      }));`;
    const output = await defaultRun(["-e", program], {
      executable: process.execPath,
      environment: {
        PATH: process.env.PATH,
        XDG_CONFIG_HOME: "bad",
        XDG_STATE_HOME: "bad",
        XDG_CACHE_HOME: "bad",
        XDG_DATA_HOME: "bad",
      },
    });
    expect(JSON.parse(output)).toEqual({
      xdg: [null, null, null, null],
      logs: "false",
      metrics: "false",
      bytes: 0,
    });
  });

  it("refuses a production flag before any subprocess or fetch", async () => {
    const db = database();
    const runner = sqliteRunner(db);
    const product = productFetch();
    try {
      await expect(
        seedStaging(
          { ...options, "--deployment-environment": "production" },
          { readFile: readFile(staging), run: runner.run, fetch: product.fetch, environment },
        ),
      ).rejects.toThrow("deployment environment is not staging");
      expect(runner.calls).toHaveLength(0);
      expect(product.calls).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("refuses a production resolved config before any subprocess or fetch", async () => {
    const db = database();
    const runner = sqliteRunner(db);
    const product = productFetch();
    const production = {
      env: {
        processor: {
          name: "prd-trustheader-processor",
          d1_databases: [{ binding: "DB", database_name: "prd-trustheader" }],
        },
      },
    };
    try {
      await expect(
        seedStaging(options, {
          readFile: readFile(production),
          run: runner.run,
          fetch: product.fetch,
          environment,
        }),
      ).rejects.toThrow("not staging-shaped");
      expect(runner.calls).toHaveLength(0);
      expect(product.calls).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("skips POST for an existing active monitored domain", async () => {
    const product = productFetch();
    expect(await ensureDomain(new URL(environment.E2E_BASE_URL), environment, product.fetch)).toBe(
      0,
    );
    expect(product.calls).toEqual([["/api/v1/domains", "GET"]]);
  });

  it("creates a due export through the API and waits for an artifact readback", async () => {
    const calls = [];
    const fetcher = async (url, request) => {
      const path = new URL(url).pathname;
      calls.push({ path, method: request.method, body: request.body });
      const data =
        path === "/api/v1/scheduled-exports" && request.method === "GET"
          ? { schedules: [] }
          : request.method === "POST"
            ? { schedule: { scheduleId: "synthetic-schedule" } }
            : { artifacts: [{ artifactId: "synthetic-artifact" }] };
      return { ok: true, json: async () => ({ data }) };
    };
    expect(
      await ensureExport(
        new URL(environment.E2E_BASE_URL),
        environment,
        fetcher,
        new Date("2026-09-22T10:05:00Z"),
        async () => {},
      ),
    ).toBe(1);
    const post = calls.find((call) => call.method === "POST");
    expect(JSON.parse(post.body).anchorAt).toBe("2026-09-20T00:07:00.000Z");
    expect(calls.at(-1).path).toBe("/api/v1/scheduled-exports/synthetic-schedule");
  });

  it("reuses a pending corpus export schedule after an interrupted run", async () => {
    const methods = [];
    let detailReads = 0;
    const fetcher = async (url, request) => {
      methods.push(request.method);
      const data =
        new URL(url).pathname === "/api/v1/scheduled-exports"
          ? {
              schedules: [
                {
                  scheduleId: "synthetic-schedule",
                  scope: { kind: "policy-domain", policyDomain: "example.invalid" },
                  cadence: { unit: "day", interval: 1, atUtc: "00:07" },
                },
              ],
            }
          : { artifacts: detailReads++ === 0 ? [] : [{ artifactId: "synthetic-artifact" }] };
      return { ok: true, json: async () => ({ data }) };
    };
    expect(
      await ensureExport(
        new URL(environment.E2E_BASE_URL),
        environment,
        fetcher,
        new Date("2026-09-22T10:05:00Z"),
        async () => {},
      ),
    ).toBe(0);
    expect(methods).toEqual(["GET", "GET", "GET"]);
  });

  it("searches later schedule pages before creating a duplicate", async () => {
    const paths = [];
    const fetcher = async (url) => {
      const path = new URL(url).pathname + new URL(url).search;
      paths.push(path);
      const data =
        path === "/api/v1/scheduled-exports"
          ? { schedules: [], nextCursor: "page-two" }
          : path.includes("?cursor=")
            ? { schedules: [{ scheduleId: "existing" }], nextCursor: null }
            : { artifacts: [{ artifactId: "existing-artifact" }] };
      return { ok: true, json: async () => ({ data }) };
    };
    expect(await ensureExport(new URL(environment.E2E_BASE_URL), environment, fetcher)).toBe(0);
    expect(paths).toEqual([
      "/api/v1/scheduled-exports",
      "/api/v1/scheduled-exports?cursor=page-two",
      "/api/v1/scheduled-exports/existing",
    ]);
  });

  it("applies to an empty migrated database and creates zero rows on the second run", async () => {
    const db = database();
    try {
      const runner = sqliteRunner(db);
      const product = productFetch();
      const deps = {
        readFile: readFile(staging),
        run: runner.run,
        fetch: product.fetch,
        environment,
      };
      const first = await seedStaging(options, deps);
      expect(first.classes.report.created).toBeGreaterThan(0);
      expect(first.classes.assessment_run.created).toBeGreaterThan(0);
      expect(first.domainCreated).toBe(0);
      const second = await seedStaging(options, deps);
      expect(Object.values(second.classes).every((item) => item.created === 0)).toBe(true);
      expect(second.classes.alert_rule.updated).toBe(1);
      expect(second.exportCreated).toBe(0);
      expect(runner.calls.filter((args) => args.includes("--file"))).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("reads Wrangler's remote --file progress and aggregate write summary", async () => {
    const db = database();
    try {
      const runner = sqliteRunner(db);
      let fileRuns = 0;
      const run = async (args) => {
        const output = await runner.run(args);
        if (!args.includes("--file")) return output;
        const directRows = JSON.parse(output).flatMap((batch) => batch.results ?? []);
        const writes = directRows.reduce((sum, row) => sum + (row.direct_changes ?? 0), 0);
        const summary = {
          results: [{ "Total queries executed": directRows.length, "Rows written": writes }],
          meta: { rows_written: writes },
        };
        return `├ Checking [upload] progress\n│ Uploading complete.\n${JSON.stringify(
          fileRuns++ === 0 ? [summary] : summary,
        )}`;
      };
      const deps = {
        readFile: readFile(staging),
        run,
        fetch: productFetch().fetch,
        environment,
      };
      const first = await seedStaging(options, deps);
      expect(first.classes.report.created).toBeGreaterThan(0);
      const second = await seedStaging(options, deps);
      expect(Object.values(second.classes).every((item) => item.created === 0)).toBe(true);
      expect(second.totals.updated).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("adds the corpus beside a legacy domain without changing its tenant or rows", async () => {
    const db = database();
    try {
      db.exec(
        "UPDATE tenant SET name = 'Legacy tenant' WHERE tenant_id = 'default'; INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active) VALUES ('default','legacy.example.test','2026-01-01T00:00:00Z','central','0123456789abcdef0123456789abcdef0123456789abcdef',1);",
      );
      const before = db
        .prepare("SELECT * FROM monitored_domain WHERE domain = 'legacy.example.test'")
        .get();
      const runner = sqliteRunner(db);
      const product = productFetch();
      const deps = {
        readFile: readFile(staging),
        run: runner.run,
        fetch: product.fetch,
        environment,
      };
      const result = await seedStaging(options, deps);
      expect(result.classes.monitored_domain.created).toBeGreaterThan(0);
      expect(db.prepare("SELECT name FROM tenant WHERE tenant_id = 'default'").get().name).toBe(
        "Legacy tenant",
      );
      expect(
        db.prepare("SELECT * FROM monitored_domain WHERE domain = 'legacy.example.test'").get(),
      ).toEqual(before);
      const second = await seedStaging(options, deps);
      expect(Object.values(second.classes).every((item) => item.created === 0)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("converges a readable legacy corpus alert row and creates nothing on the second run", async () => {
    const db = database();
    try {
      db.exec(
        `INSERT INTO alert_rule
           (id,tenant_id,rule_type,config_json,is_enabled,created_at,updated_at)
         VALUES
           (9401,'default','new-source',
            '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":60,"dedupeWindowSeconds":60,"baselineWindowDays":null,"comparisonWindowDays":null,"suppressions":[],"parameters":{"severity":"info"},"_seed":"dx-corpus"}',
            0,'2025-01-01','2025-01-01')`,
      );
      const runner = sqliteRunner(db);
      const deps = {
        readFile: readFile(staging),
        run: runner.run,
        fetch: productFetch().fetch,
        environment,
      };

      const first = await seedStaging(options, deps);
      expect(first.classes.alert_rule).toMatchObject({ created: 0, updated: 1 });
      const row = db.prepare("SELECT config_json, is_enabled FROM alert_rule WHERE id=9401").get();
      expect(JSON.parse(row.config_json)).toMatchObject({
        configVersion: 1,
        delivery: "digest",
        evaluationIntervalSeconds: 3600,
        parameters: { severity: "warn" },
      });
      expect(row.is_enabled).toBe(1);

      const second = await seedStaging(options, deps);
      expect(Object.values(second.classes).every((item) => item.created === 0)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("keeps a legacy tenant and non-reserved row and refuses a numeric-id collision before a write", async () => {
    const db = database();
    try {
      db.exec(
        "UPDATE tenant SET name = 'Legacy tenant' WHERE tenant_id = 'default'; INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active) VALUES ('default','legacy.example.test','2026-01-01T00:00:00Z','central','0123456789abcdef0123456789abcdef0123456789abcdef',1); INSERT INTO report (id,tenant_id,report_type,reporter_org,reporter_email,external_report_id,policy_domain,period_start,period_end,r2_key,schema_generation,received_at,record_count) VALUES (9001,'default','dmarc-aggregate','Legacy','legacy@example.test','legacy','legacy.example.test',1,2,'legacy','rfc9990','2026-01-01T00:00:00Z',1);",
      );
      const runner = sqliteRunner(db);
      const product = productFetch();
      await expect(
        seedStaging(options, {
          readFile: readFile(staging),
          run: runner.run,
          fetch: product.fetch,
          environment,
        }),
      ).rejects.toThrow("report has 1 non-corpus numeric-id collision");
      expect(runner.calls.some((args) => args.includes("--file"))).toBe(false);
      expect(product.calls).toHaveLength(0);
      expect(db.prepare("SELECT name FROM tenant WHERE tenant_id = 'default'").get().name).toBe(
        "Legacy tenant",
      );
      expect(
        db.prepare("SELECT external_report_id FROM report WHERE id = 9001").get()
          .external_report_id,
      ).toBe("legacy");
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM monitored_domain WHERE domain = 'legacy.example.test'",
          )
          .get().count,
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it("refuses an ordinary alert rule at the reserved numeric id before fixture write", async () => {
    const db = database();
    try {
      db.exec(
        "INSERT INTO alert_rule (id,tenant_id,rule_type,config_json,is_enabled,created_at,updated_at) VALUES (9401,'default','new-source','{\"threshold\":1}',0,'2025-01-01','2025-01-01');",
      );
      const runner = sqliteRunner(db);
      const product = productFetch();
      await expect(
        seedStaging(options, {
          readFile: readFile(staging),
          run: runner.run,
          fetch: product.fetch,
          environment,
        }),
      ).rejects.toThrow("alert_rule has 1 non-corpus numeric-id collision");
      expect(runner.calls.some((args) => args.includes("--file"))).toBe(false);
      expect(db.prepare("SELECT is_enabled FROM alert_rule WHERE id=9401").get().is_enabled).toBe(
        0,
      );
    } finally {
      db.close();
    }
  });

  it("treats an unknown nullable ownership field as a collision", async () => {
    const db = database();
    try {
      db.exec(fixture);
      db.exec("UPDATE tlsrpt_policy SET mx_host=NULL WHERE id=9301");
      const runner = sqliteRunner(db);
      await expect(
        seedStaging(options, {
          readFile: readFile(staging),
          run: runner.run,
          fetch: productFetch().fetch,
          environment,
        }),
      ).rejects.toThrow("tlsrpt_policy has 1 non-corpus numeric-id collision");
      expect(runner.calls.some((args) => args.includes("--file"))).toBe(false);
    } finally {
      db.close();
    }
  });
});
