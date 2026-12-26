import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { provisionGrafana } from "../../scripts/ops/grafana-provisioning.mjs";

const ORIGIN = "https://grafana.example.invalid";
const TOKEN = "fictional-grafana-token";
const CONTACT = "Fictional operations contact";
const FOLDER = { uid: "trustheader", title: "TrustHeader" };
const RULES = "/api/v1/provisioning/alert-rules";
const DASHBOARD_UID = "dmarc-ingest-diagnostics";
const EXISTING_RULE_COLLISION_UID = "dmarc-retention-pre-resolution-backlog";
const ALERT_UIDS = [
  "dmarc-ingest-unknown-spike",
  "dmarc-ingest-dlq-spike",
  "dmarc-ingest-dlq-terminal-record-fail",
  "dmarc-ingest-inbox-capacity-shed",
  "dmarc-ingest-smtp-admission",
  "dmarc-retention-report-detail-backlog",
  "dmarc-retention-pre-resolution-backlog",
  "dmarc-ops-five-minute-cron-missed",
  "dmarc-ops-daily-cron-incomplete",
  "dmarc-ops-ingest-queue-age",
  "dmarc-ops-assessment-completion-stale",
  "dmarc-ops-worker-exception-rate",
];
const LIVENESS_CONDITIONS = {
  "five-minute-cron-missed": ["< 1", "Alerting", "0s"],
  "daily-cron-incomplete": ["< 1", "Alerting", "0s"],
  "ingest-queue-age": ["> 900", "Alerting", "0s"],
  "assessment-completion-stale": ["< 1", "Alerting", "0s"],
  "worker-exception-rate": ["> 0.1", "OK", "10m"],
};
const UNRELATED = {
  uid: "sample-unmanaged",
  folderUID: FOLDER.uid,
  ruleGroup: "TrustHeader operations",
};

function fakeGrafana() {
  const resources = new Map([
    [
      "/api/v1/provisioning/contact-points",
      [{ name: CONTACT, settings: { url: "https://receiver.example.invalid" } }],
    ],
    ["/api/datasources/uid/grafanacloud-logs", { uid: "grafanacloud-logs", type: "loki" }],
    ["/api/datasources/uid/grafanacloud-traces", { uid: "grafanacloud-traces", type: "tempo" }],
  ]);
  const writes = [];
  const reads = [];
  const fetcher = async (url, options) => {
    expect(url.origin).toBe(ORIGIN);
    expect(url.search).toBe("");
    expect(options.redirect).toBe("error");
    expect(options.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const path = url.pathname;
    if (options.method === "GET") {
      reads.push(path);
      return resources.has(path)
        ? Response.json(resources.get(path))
        : new Response(null, { status: 404 });
    }
    const body = JSON.parse(options.body);
    writes.push({ path, method: options.method, body });
    if (path === "/api/folders" && options.method === "POST") {
      expect(resources.has(`/api/folders/${body.uid}`)).toBe(false);
      resources.set(`/api/folders/${body.uid}`, { ...body, orgId: 17 });
    } else if (path === "/api/dashboards/db" && options.method === "POST") {
      const key = `/api/dashboards/uid/${body.dashboard.uid}`;
      const version = resources.get(key)?.dashboard.version ?? 0;
      expect(body.dashboard.version).toBe(version);
      expect(body.overwrite).toBe(false);
      resources.set(key, {
        meta: { folderUid: body.folderUid },
        dashboard: { ...body.dashboard, version: version + 1, editable: true },
      });
    } else if (path === RULES && options.method === "POST") {
      const key = `${RULES}/${body.uid}`;
      expect(resources.has(key)).toBe(false);
      resources.set(key, { ...body, provenance: "api" });
    } else if (path === `${RULES}/${body.uid}` && options.method === "PUT") {
      expect(resources.has(path)).toBe(true);
      resources.set(path, { ...body, provenance: "api" });
    } else {
      throw new Error("Unexpected Grafana write");
    }
    return new Response(null, { status: 200 });
  };
  return { resources, writes, reads, fetcher };
}

let directory;
let env;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "grafana-provisioning-"));
  const file = join(directory, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  env = {
    GRAFANA_PROVISION_ORIGIN: ORIGIN,
    GRAFANA_PROVISION_TOKEN_FILE: file,
    GRAFANA_PROVISION_CONTACT_POINT: CONTACT,
  };
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

describe("TrustHeader Grafana provisioning", () => {
  it("launches the operator entrypoint but refuses an unconfigured stack without contacting Grafana", () => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../../scripts/ops/provision-grafana.mjs", import.meta.url))],
      {
        env: {},
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(
      "Set GRAFANA_PROVISION_ORIGIN to the verified HTTPS API origin",
    );
    expect(result.stdout).toBe("");
  }, 15_000);

  it("sends the folder, stable IDs, data source references and existing receiver on the actual apply path", async () => {
    const server = fakeGrafana();
    const result = await provisionGrafana(env, server.fetcher);
    expect(result).toEqual({
      folder: FOLDER,
      dashboard: DASHBOARD_UID,
      rules: ALERT_UIDS,
      contactPointVerified: true,
      writes: ALERT_UIDS.length + 2,
    });
    expect(JSON.stringify(result)).not.toContain(CONTACT);
    expect(server.writes[0].body).toEqual(FOLDER);
    const dashboard = server.writes.find((write) => write.path === "/api/dashboards/db").body;
    expect(dashboard).toMatchObject({
      folderUid: "trustheader",
      dashboard: { uid: DASHBOARD_UID },
    });
    const panels = dashboard.dashboard.panels;
    expect(panels).toHaveLength(12);
    for (const panel of panels) {
      const trace = panel.id === 10;
      const datasource = trace
        ? { type: "tempo", uid: "grafanacloud-traces" }
        : { type: "loki", uid: "grafanacloud-logs" };
      expect(panel.datasource).toEqual(datasource);
      expect(panel.targets).toEqual([
        expect.objectContaining({
          datasource,
          ...(trace
            ? { queryType: "traceql", query: expect.any(String) }
            : { expr: expect.any(String) }),
        }),
      ]);
    }
    const alerts = server.writes.filter((write) => write.path === RULES).map(({ body }) => body);
    expect(alerts.map((rule) => rule.uid)).toEqual(ALERT_UIDS);
    for (const alert of alerts) {
      expect(alert).toMatchObject({
        folderUID: "trustheader",
        ruleGroup: "TrustHeader operations",
        orgID: 17,
        isPaused: false,
        notification_settings: { receiver: CONTACT },
      });
      expect(alert.uid).toMatch(/^[\w-]{1,40}$/u);
      expect(alert.data[0]).toMatchObject({
        datasourceUid: "grafanacloud-logs",
        model: { datasource: { type: "loki", uid: "grafanacloud-logs" }, queryType: "instant" },
      });
      const condition = alert.data.find((query) => query.refId === alert.condition);
      if (alert.uid.startsWith("dmarc-ops-")) {
        const kind = alert.uid.slice("dmarc-ops-".length);
        const [comparison, noDataState, duration] = LIVENESS_CONDITIONS[kind];
        expect(alert).toMatchObject({
          noDataState,
          execErrState: "Error",
          for: duration,
          annotations: {
            runbook_url: expect.stringMatching(
              new RegExp(`/operational-liveness\\.md#${kind}$`, "u"),
            ),
          },
        });
        expect(condition).toMatchObject({
          datasourceUid: "__expr__",
          model: { type: "math", expression: `$signal ${comparison}` },
        });
      } else if (alert.uid.startsWith("dmarc-retention-")) {
        expect(alert).toMatchObject({
          noDataState: "KeepLast",
          execErrState: "Error",
          for: "0s",
          labels: { alert_family: "retention", severity: "critical" },
        });
        const path = alert.uid.slice("dmarc-retention-".length, -"-backlog".length);
        expect(alert.data[0]).toMatchObject({
          refId: "backlog",
          model: { expr: expect.stringContaining(`event="${path}-retention-completed"`) },
        });
        expect(condition).toMatchObject({
          datasourceUid: "__expr__",
          model: { type: "math", expression: "$backlog > 0" },
        });
      } else {
        expect(condition).toMatchObject({
          datasourceUid: "__expr__",
          model: { type: "math", expression: expect.stringMatching(/^\$\w+ > \d/u) },
        });
      }
    }
    expect(alerts[0].data.find(({ refId }) => refId === "ratio").model.expression).toBe(
      "$numerator / ($received + ($received == 0))",
    );
    expect(alerts[0].data[0].model.expr).toContain("or vector(0)");
  });

  it("queries both production and historical streams for the same ingest counters", async () => {
    const server = fakeGrafana();
    await provisionGrafana(env, server.fetcher);
    const { dashboard } = server.resources.get(`/api/dashboards/uid/${DASHBOARD_UID}`);
    const ingest = "prd-trustheader-ingest|dmarc-reporties-ingest";
    const processor = "prd-trustheader-processor|dmarc-reporties-processor";
    for (const [id, services] of [
      [1, ingest],
      [2, processor],
      [3, processor],
      [4, processor],
      [5, processor],
      [6, `${ingest}|${processor}`],
      [7, processor],
      [8, `${ingest}|${processor}`],
      [9, `${ingest}|${processor}`],
      [11, processor],
    ]) {
      const panel = dashboard.panels.find((candidate) => candidate.id === id);
      expect(panel?.targets[0]?.expr, `panel ${id}`).toContain(
        `{service_name=~"${services}"} | json | event="ingest.metric"`,
      );
    }
  });

  it("searches for production Worker traces without requiring the legacy correlation span schema", async () => {
    const server = fakeGrafana();
    await provisionGrafana(env, server.fetcher);
    const { dashboard } = server.resources.get(`/api/dashboards/uid/${DASHBOARD_UID}`);
    expect(dashboard.panels.find(({ id }) => id === 10)?.targets).toEqual([
      expect.objectContaining({
        queryType: "traceql",
        query:
          '{ resource.service.name = "prd-trustheader-ingest" || resource.service.name = "prd-trustheader-processor" }',
      }),
    ]);
  });

  it("shows capture edge outcomes from the production ingest stream only", async () => {
    const server = fakeGrafana();
    await provisionGrafana(env, server.fetcher);
    const { dashboard } = server.resources.get(`/api/dashboards/uid/${DASHBOARD_UID}`);
    expect(dashboard.panels.find(({ id }) => id === 12)).toMatchObject({
      type: "logs",
      datasource: { type: "loki", uid: "grafanacloud-logs" },
      targets: [
        {
          queryType: "range",
          expr: '{service_name="prd-trustheader-ingest"} |= "inbound-capture-edge-outcome"',
        },
      ],
    });
  });

  it("does not rewrite matching objects and repairs drift by UID without replacing the rule group", async () => {
    const server = fakeGrafana();
    server.resources.set(`${RULES}/${UNRELATED.uid}`, UNRELATED);
    await provisionGrafana(env, server.fetcher);
    server.writes.length = 0;
    server.reads.length = 0;
    expect(await provisionGrafana(env, server.fetcher)).toMatchObject({
      writes: 0,
      rules: ALERT_UIDS,
    });
    expect(server.writes).toEqual([]);
    const dashboardPath = `/api/dashboards/uid/${DASHBOARD_UID}`;
    const driftedRule = `${RULES}/${ALERT_UIDS[0]}`;
    expect(server.reads.filter((path) => path === driftedRule)).toHaveLength(2);
    expect(server.reads.filter((path) => path === dashboardPath)).toHaveLength(2);
    server.resources.get(driftedRule).notification_settings.receiver = "Wrong contact";
    server.resources.get(dashboardPath).dashboard.panels[0].targets[0].expr = "vector(42)";
    expect(await provisionGrafana(env, server.fetcher)).toMatchObject({ writes: 2 });
    expect(server.writes.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/api/dashboards/db"],
      ["PUT", driftedRule],
    ]);
    expect(server.resources.get(driftedRule).notification_settings.receiver).toBe(CONTACT);
    expect(server.resources.get(dashboardPath).dashboard.panels[0].targets[0].expr).not.toBe(
      "vector(42)",
    );
    expect(server.resources.get(`${RULES}/${UNRELATED.uid}`)).toEqual(UNRELATED);
  });

  it.each([
    [
      "missing contact point",
      "/api/v1/provisioning/contact-points",
      [{ name: "Unapproved contact" }],
      /contact point was not found/u,
    ],
    [
      "wrong data source",
      "/api/datasources/uid/grafanacloud-logs",
      { uid: "grafanacloud-logs", type: "tempo" },
      /Data source UID or type mismatch/u,
    ],
    [
      "folder UID collision",
      "/api/folders/trustheader",
      { ...FOLDER, title: "Unrelated folder", orgId: 17 },
      /Folder identity mismatch/u,
    ],
    [
      "dashboard UID collision",
      `/api/dashboards/uid/${DASHBOARD_UID}`,
      { dashboard: { uid: DASHBOARD_UID }, meta: { folderUid: "another-folder" } },
      /Dashboard UID already exists outside/u,
    ],
    [
      "rule UID collision",
      `${RULES}/${EXISTING_RULE_COLLISION_UID}`,
      { uid: EXISTING_RULE_COLLISION_UID, folderUID: "another-folder" },
      /rule UID already exists outside/u,
    ],
  ])("does not write anything on %s", async (_label, path, value, diagnostic) => {
    const server = fakeGrafana();
    server.resources.set("/api/folders/trustheader", { ...FOLDER, orgId: 17 });
    server.resources.set(path, value);
    await expect(provisionGrafana(env, server.fetcher)).rejects.toThrow(diagnostic);
    expect(server.writes).toEqual([]);
  });

  it("fails if Grafana accepts a write but read-back loses the intended route", async () => {
    const server = fakeGrafana();
    await expect(
      provisionGrafana(env, async (url, options) => {
        const response = await server.fetcher(url, options);
        if (
          options.method === "GET" &&
          url.pathname === `${RULES}/${ALERT_UIDS[0]}` &&
          response.ok
        ) {
          const rule = await response.json();
          return Response.json({ ...rule, notification_settings: { receiver: "Wrong contact" } });
        }
        return response;
      }),
    ).rejects.toThrow(`${ALERT_UIDS[0]}: read-back does not match the alert definition`);
  });

  it("reports HTTP failures without exposing the response body or private inputs", async () => {
    await expect(
      provisionGrafana(
        env,
        async () => new Response(`${ORIGIN} ${CONTACT} ${TOKEN}`, { status: 403 }),
      ),
    ).rejects.toThrow(/^folder: GET returned HTTP 403$/u);
  });
});
