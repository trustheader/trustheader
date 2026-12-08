import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { INGEST_ALERT_DEFINITIONS } from "../../src/observability/alerts.ts";
import {
  GRAFANA_DATASOURCE_REFS,
  INGEST_DIAGNOSTICS_DASHBOARD,
} from "../../src/observability/dashboard.ts";

const FOLDER = { uid: "trustheader", title: "TrustHeader" };
const RULE_GROUP = "TrustHeader operations";
const FOLDER_PATH = `/api/folders/${FOLDER.uid}`;
const RULES_PATH = "/api/v1/provisioning/alert-rules";
const DASHBOARD_PATH = "/api/dashboards/db";
const DASHBOARD_READ_PATH = `/api/dashboards/uid/${INGEST_DIAGNOSTICS_DASHBOARD.uid}`;
const DATASOURCES = {
  logs: { type: "loki", uid: GRAFANA_DATASOURCE_REFS.logs },
  traces: { type: "tempo", uid: GRAFANA_DATASOURCE_REFS.traces },
  expression: { type: "__expr__", uid: "__expr__" },
};
const CONDITION_REF = "threshold";

// Only this error type carries a message the CLI can show. Messages never include
// response bodies, request URLs, contact point names or exceptions from fetch/fs.
export class GrafanaProvisioningError extends Error {}

function fail(message) {
  throw new GrafanaProvisioningError(message);
}

function expressionQuery(refId, expression) {
  return {
    refId,
    datasourceUid: DATASOURCES.expression.uid,
    relativeTimeRange: { from: 0, to: 0 },
    model: { refId, datasource: DATASOURCES.expression, type: "math", expression },
  };
}

function alertPayload(rule, receiver) {
  if (rule.requiresRuntimeDomainKey !== undefined) fail("Refusing a retired no-report rule");
  const data = rule.queries.map((query) => {
    if (query.datasource === "expression") return expressionQuery(query.refId, query.expression);
    return {
      refId: query.refId,
      datasourceUid: DATASOURCES.logs.uid,
      // The LogQL expression holds the lookback window; evaluate it now, not as a range series.
      relativeTimeRange: { from: 300, to: 0 },
      model: {
        refId: query.refId,
        datasource: DATASOURCES.logs,
        expr: query.query,
        queryType: "instant",
      },
    };
  });
  const comparator = rule.condition.operator === "gt" ? ">" : "<";
  data.push(
    expressionQuery(
      CONDITION_REF,
      `$${rule.condition.refId} ${comparator} ${rule.condition.threshold}`,
    ),
  );
  return {
    uid: rule.uid,
    folderUID: FOLDER.uid,
    ruleGroup: RULE_GROUP,
    title: rule.title,
    condition: CONDITION_REF,
    data,
    for: rule.for === "0m" ? "0s" : rule.for,
    noDataState: rule.noDataState,
    execErrState: rule.errorState,
    isPaused: false,
    labels: { ...rule.labels, severity: rule.severity },
    annotations: rule.annotations,
    notification_settings: { receiver },
  };
}

function dashboardPayload() {
  let y = 0;
  let x = 0;
  return {
    uid: INGEST_DIAGNOSTICS_DASHBOARD.uid,
    title: INGEST_DIAGNOSTICS_DASHBOARD.title,
    schemaVersion: 39,
    time: INGEST_DIAGNOSTICS_DASHBOARD.time,
    panels: INGEST_DIAGNOSTICS_DASHBOARD.panels.map((panel) => {
      const { id, title, type, description } = panel;
      const unit = panel.unit === "{report}" ? "suffix: reports" : panel.unit;
      const w = type === "stat" ? 4 : 24;
      const h = type === "stat" ? 4 : 8;
      if (x + w > 24) {
        x = 0;
        y += 4;
      }
      const gridPos = { x, y, w, h };
      x += w;
      if (x === 24) {
        x = 0;
        y += h;
      }
      const datasource = DATASOURCES[panel.datasource];
      const target = { refId: "A", datasource };
      return {
        id,
        title,
        type,
        description,
        gridPos,
        datasource,
        targets: [
          panel.datasource === "traces"
            ? { ...target, query: panel.query, queryType: "traceql" }
            : {
                ...target,
                expr: panel.query,
                queryType: type === "stat" || type === "table" ? "instant" : "range",
              },
        ],
        ...(unit === undefined ? {} : { fieldConfig: { defaults: { unit }, overrides: [] } }),
      };
    }),
  };
}

async function settings(env) {
  const {
    GRAFANA_PROVISION_ORIGIN,
    GRAFANA_PROVISION_TOKEN_FILE,
    GRAFANA_PROVISION_CONTACT_POINT,
  } = env;
  let origin;
  try {
    const url = new URL(GRAFANA_PROVISION_ORIGIN);
    if (url.protocol === "https:" && url.origin === GRAFANA_PROVISION_ORIGIN) origin = url.origin;
  } catch {
    // Use the safe error below, not the URL parser's error.
  }
  if (!origin) fail("Set GRAFANA_PROVISION_ORIGIN to the verified HTTPS API origin");
  if (!GRAFANA_PROVISION_CONTACT_POINT?.trim()) fail("Set GRAFANA_PROVISION_CONTACT_POINT");
  if (!GRAFANA_PROVISION_TOKEN_FILE || !isAbsolute(GRAFANA_PROVISION_TOKEN_FILE)) {
    fail("Set GRAFANA_PROVISION_TOKEN_FILE to an absolute path");
  }
  let token;
  try {
    token = (await readFile(GRAFANA_PROVISION_TOKEN_FILE, "utf8")).trim();
  } catch {
    fail("Could not read GRAFANA_PROVISION_TOKEN_FILE");
  }
  if (!token || /\s/u.test(token)) fail("Invalid token in GRAFANA_PROVISION_TOKEN_FILE");
  return { origin, token, receiver: GRAFANA_PROVISION_CONTACT_POINT };
}

function api({ origin, token }, fetcher) {
  return async (resource, path, { method = "GET", optional = false, body } = {}) => {
    let response;
    try {
      response = await fetcher(new URL(path, origin), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      fail(`${resource}: ${method} request failed`);
    }
    if (!response.ok || method !== "GET") {
      await response.body?.cancel().catch(() => {});
      if (optional && method === "GET" && response.status === 404) return undefined;
      if (!response.ok) fail(`${resource}: ${method} returned HTTP ${response.status}`);
      return;
    }
    try {
      return await response.json();
    } catch {
      fail(`${resource}: invalid JSON on read`);
    }
  };
}

// Grafana may add fields (versions, query defaults). Every managed field must
// survive read-back, including every query and panel; array membership is exact.
function hasSpec(actual, expected) {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => hasSpec(actual[index], item))
    );
  }
  if (expected !== null && typeof expected === "object") {
    return (
      actual !== null &&
      typeof actual === "object" &&
      Object.entries(expected).every(([key, item]) => hasSpec(actual[key], item))
    );
  }
  return actual === expected;
}

function verifyFolder(folder) {
  if (
    !hasSpec(folder, FOLDER) ||
    (folder.parentUid && folder.parentUid !== "general") ||
    !Number.isSafeInteger(folder.orgId) ||
    folder.orgId < 1
  ) {
    fail("Folder identity mismatch: expected the top-level TrustHeader folder");
  }
}

/** Apply just the TrustHeader definitions and return a report containing no private settings. */
export async function provisionGrafana(env, fetcher = (...args) => fetch(...args)) {
  const config = await settings(env);
  const request = api(config, fetcher);
  const rules = INGEST_ALERT_DEFINITIONS.map((rule) => alertPayload(rule, config.receiver));
  const dashboard = dashboardPayload();
  let folder = await request("folder", FOLDER_PATH, { optional: true });
  if (folder !== undefined) verifyFolder(folder);

  // Read all prerequisites and check UID ownership before making any writes.
  const points = await request("contact points", "/api/v1/provisioning/contact-points");
  if (!Array.isArray(points) || !points.some((point) => point?.name === config.receiver)) {
    fail("The configured existing contact point was not found");
  }
  for (const datasource of [DATASOURCES.logs, DATASOURCES.traces]) {
    const actual = await request("data source", `/api/datasources/uid/${datasource.uid}`);
    if (!hasSpec(actual, datasource)) fail("Data source UID or type mismatch");
  }
  const currentDashboard = await request("dashboard", DASHBOARD_READ_PATH, { optional: true });
  if (
    currentDashboard !== undefined &&
    (folder === undefined ||
      currentDashboard?.meta?.folderUid !== FOLDER.uid ||
      currentDashboard?.dashboard?.uid !== dashboard.uid ||
      !Number.isSafeInteger(currentDashboard.dashboard.version) ||
      currentDashboard.dashboard.version < 1)
  ) {
    fail("Dashboard UID already exists outside the TrustHeader folder or is not versioned");
  }
  const currentRules = [];
  for (const rule of rules) {
    const current = await request(rule.uid, `${RULES_PATH}/${rule.uid}`, { optional: true });
    if (
      current !== undefined &&
      (folder === undefined ||
        !hasSpec(current, { uid: rule.uid, folderUID: FOLDER.uid, ruleGroup: RULE_GROUP }))
    ) {
      fail(`${rule.uid}: rule UID already exists outside the TrustHeader folder or rule group`);
    }
    currentRules.push(current);
  }

  let writes = 0;
  if (folder === undefined) {
    await request("folder", "/api/folders", { method: "POST", body: FOLDER });
    writes += 1;
    folder = await request("folder", FOLDER_PATH);
    verifyFolder(folder);
  }
  if (!hasSpec(currentDashboard?.dashboard, dashboard)) {
    await request("dashboard", DASHBOARD_PATH, {
      method: "POST",
      body: {
        folderUid: FOLDER.uid,
        overwrite: false,
        dashboard: { ...dashboard, version: currentDashboard?.dashboard.version ?? 0 },
      },
    });
    writes += 1;
  }
  for (const [index, rule] of rules.entries()) {
    const current = currentRules[index];
    if (hasSpec(current, rule)) continue;
    const path = current === undefined ? RULES_PATH : `${RULES_PATH}/${rule.uid}`;
    await request(rule.uid, path, {
      method: current === undefined ? "POST" : "PUT",
      body: { ...rule, orgID: folder.orgId },
    });
    writes += 1;
  }

  verifyFolder(await request("folder", FOLDER_PATH));
  const actualDashboard = await request("dashboard", DASHBOARD_READ_PATH);
  if (!hasSpec(actualDashboard, { meta: { folderUid: FOLDER.uid }, dashboard })) {
    fail("Dashboard read-back does not match the TrustHeader definition");
  }
  for (const rule of rules) {
    const actual = await request(rule.uid, `${RULES_PATH}/${rule.uid}`);
    if (!hasSpec(actual, rule)) fail(`${rule.uid}: read-back does not match the alert definition`);
  }
  return {
    folder: FOLDER,
    dashboard: dashboard.uid,
    rules: rules.map((rule) => rule.uid),
    contactPointVerified: true,
    writes,
  };
}
