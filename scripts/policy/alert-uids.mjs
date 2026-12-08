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

function topLevelDeclarators(program) {
  const declarators = [];
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    declarators.push(...declaration.declarations);
  }
  return declarators;
}

function namedStringProperty(program, variableName, property) {
  for (const declaration of topLevelDeclarators(program)) {
    if (declaration.id?.type !== "Identifier" || declaration.id.name !== variableName) continue;
    if (declaration.init?.type !== "ObjectExpression") {
      return undefined;
    }
    for (const member of declaration.init.properties) {
      if (member.type === "Property" && propertyKeyName(member.key, member.computed) === property) {
        const value = stringLiteralValue(member.value);
        if (value !== null) return value;
      }
    }
  }
  return undefined;
}

function fixedSubjectKeyLength(program) {
  for (const declaration of topLevelDeclarators(program)) {
    if (
      declaration.id?.type !== "Identifier" ||
      declaration.id.name !== "SUBJECT_KEY_PATTERN" ||
      declaration.init?.type !== "Literal" ||
      declaration.init.regex === undefined
    ) {
      continue;
    }
    const raw =
      declaration.init.raw ?? `/${declaration.init.regex.pattern}/${declaration.init.regex.flags}`;
    const match = /^\/\^\[[^\]]+\]\{(\d+)\}\$\/[a-z]*$/u.exec(raw);
    return match === null ? undefined : Number(match[1]);
  }
  return undefined;
}

export async function validateAlertUids(root) {
  const alertsPath = path.join(root, "src/observability/alerts.ts");
  const telemetryPath = path.join(root, "src/observability/telemetry.ts");
  const [alertsSource, telemetrySource] = await Promise.all([
    readFile(alertsPath, "utf8"),
    readFile(telemetryPath, "utf8"),
  ]);
  const alertsFile = parseAst(alertsPath, alertsSource);
  const telemetryFile = parseAst(telemetryPath, telemetrySource);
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

  const templateUid = namedStringProperty(alertsFile, "NO_REPORT_ALERT_TEMPLATE", "uid");
  const domainKeyLength = fixedSubjectKeyLength(telemetryFile);
  if (templateUid === undefined) {
    failures.push("Alert UID policy: NO_REPORT_ALERT_TEMPLATE must declare a static string UID.");
  }
  if (domainKeyLength === undefined) {
    failures.push(
      "Alert UID policy: SUBJECT_KEY_PATTERN must declare a fixed maximum domain-key length.",
    );
  }
  if (templateUid !== undefined && domainKeyLength !== undefined) {
    const derivedLength = templateUid.length + 1 + domainKeyLength;
    if (derivedLength > MAX_ALERT_UID_LENGTH) {
      failures.push(
        `Alert UID policy: derived no-report UID is ${derivedLength} characters (${templateUid.length} template + 1 separator + ${domainKeyLength} domain key); platform maximum is ${MAX_ALERT_UID_LENGTH}.`,
      );
    }
  }

  return failures;
}
