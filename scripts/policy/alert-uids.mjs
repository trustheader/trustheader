import { readFile } from "node:fs/promises";
import path from "node:path";

import ts from "typescript-compiler-api";

// Grafana's ProvisionedAlertRule schema caps uid at maxLength 40 and applies
// pattern ^[a-zA-Z0-9-_]+$. Keep both constraints here so source-only alert
// changes cannot pass locally while remaining impossible to provision.
export const MAX_ALERT_UID_LENGTH = 40;
export const ALERT_UID_PATTERN_SOURCE = "^[a-zA-Z0-9-_]+$";
const ALERT_UID_PATTERN = new RegExp(ALERT_UID_PATTERN_SOURCE, "u");

function propertyName(node) {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined;
}

function staticAlertUids(sourceFile) {
  const result = [];
  function visit(node) {
    if (
      ts.isPropertyAssignment(node) &&
      propertyName(node.name) === "uid" &&
      ts.isStringLiteral(node.initializer)
    ) {
      result.push(node.initializer.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return result;
}

function namedStringProperty(sourceFile, variableName, property) {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== variableName) continue;
      if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) {
        return undefined;
      }
      for (const member of declaration.initializer.properties) {
        if (
          ts.isPropertyAssignment(member) &&
          propertyName(member.name) === property &&
          ts.isStringLiteral(member.initializer)
        ) {
          return member.initializer.text;
        }
      }
    }
  }
  return undefined;
}

function fixedSubjectKeyLength(sourceFile) {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.name.text !== "SUBJECT_KEY_PATTERN" ||
        !declaration.initializer ||
        !ts.isRegularExpressionLiteral(declaration.initializer)
      ) {
        continue;
      }
      const match = /^\/\^\[[^\]]+\]\{(\d+)\}\$\/[a-z]*$/u.exec(
        declaration.initializer.getText(sourceFile),
      );
      return match === null ? undefined : Number(match[1]);
    }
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
  const alertsFile = ts.createSourceFile(
    alertsPath,
    alertsSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const telemetryFile = ts.createSourceFile(
    telemetryPath,
    telemetrySource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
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
