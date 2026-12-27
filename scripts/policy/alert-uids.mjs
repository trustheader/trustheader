import { readFile } from "node:fs/promises";
import path from "node:path";

import { parseAst, propertyKeyName, stringLiteralValue, walkAst } from "../shared/estree.mjs";

// Grafana's ProvisionedAlertRule schema caps uid at maxLength 40 and applies
// pattern ^[a-zA-Z0-9-_]+$. Keep both constraints here so source-only alert
// changes cannot pass locally while remaining impossible to provision.
export const MAX_ALERT_UID_LENGTH = 40;
export const ALERT_UID_PATTERN_SOURCE = "^[a-zA-Z0-9-_]+$";
const ALERT_UID_PATTERN = new RegExp(ALERT_UID_PATTERN_SOURCE, "u");

function staticAlertUids(program) {
  const result = [];
  walkAst(program, (node) => {
    if (
      node.type === "Property" &&
      node.kind === "init" &&
      propertyKeyName(node.key, node.computed) === "uid"
    ) {
      const uid = stringLiteralValue(node.value);
      if (uid !== null) result.push(uid);
    }
  });
  return result;
}

export async function validateAlertUids(root) {
  const alertsPath = path.join(root, "src/observability/alerts.ts");
  const alertsSource = await readFile(alertsPath, "utf8");
  const alertsFile = parseAst(alertsPath, alertsSource);
  const failures = [];
  const uids = staticAlertUids(alertsFile);

  if (uids.length === 0) {
    failures.push("Alert UID policy: no static alert UIDs found in src/observability/alerts.ts.");
  }
  for (const uid of uids) {
    if (uid.length > MAX_ALERT_UID_LENGTH) {
      failures.push(
        `Alert UID policy: static UID ${JSON.stringify(uid)} is ${uid.length} characters; platform maximum is ${MAX_ALERT_UID_LENGTH}.`,
      );
    }
    if (!ALERT_UID_PATTERN.test(uid)) {
      failures.push(
        `Alert UID policy: static UID ${JSON.stringify(uid)} does not match ${ALERT_UID_PATTERN_SOURCE}.`,
      );
    }
  }

  return failures;
}
