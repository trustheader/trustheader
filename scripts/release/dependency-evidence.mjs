#!/usr/bin/env node
/* global console, process */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCHEMA_VERSION = 1;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// The advisory endpoint flaps: it answers a well-formed JSON error envelope carrying either a 503
// or a network timeout, and it does so regardless of which audit flags are sent. Bound each attempt
// with an explicit fetch timeout rather than npm's five-minute default, and retry a few times, so a
// flapping upstream costs a minute instead of the whole gate.
const AUDIT_COMMAND = [
  "npm",
  "audit",
  "--json",
  "--package-lock-only",
  "--audit-level=low",
  "--ignore-scripts",
  "--fetch-timeout=60000",
];
const AUDIT_ATTEMPTS = 4;
const AUDIT_BACKOFF_MS = [5000, 15000, 30000];
const COMPATIBLE_LICENCES = new Set([
  "0BSD",
  "Apache-2.0",
  "Apache-2.0 AND LGPL-3.0-or-later",
  "Apache-2.0 AND LGPL-3.0-or-later AND MIT",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "CC0-1.0",
  "ISC",
  "LGPL-3.0-or-later",
  "MIT",
  "MIT OR Apache-2.0",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
]);

function sortedObject(value = {}) {
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function packageName(packagePath) {
  return packagePath.slice(packagePath.lastIndexOf("node_modules/") + "node_modules/".length);
}

function hash(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function inventoryFromLockfile(lockfileText) {
  const lockfile = JSON.parse(lockfileText);
  if (lockfile.lockfileVersion !== 3 || typeof lockfile.packages !== "object") {
    throw new Error("package-lock.json must use lockfileVersion 3 and contain a packages map");
  }

  const root = lockfile.packages[""];
  if (!root || typeof root !== "object") {
    throw new Error('package-lock.json is missing its root packages[""] entry');
  }

  const productionDirect = new Set(Object.keys(root.dependencies ?? {}));
  const buildDirect = new Set(Object.keys(root.devDependencies ?? {}));
  const packages = Object.entries(lockfile.packages)
    .filter(([packagePath]) => packagePath.startsWith("node_modules/"))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([packagePath, entry]) => {
      const evidencePath = entry.link === true ? entry.resolved : packagePath;
      if (typeof evidencePath !== "string") {
        throw new Error(`Linked package ${packagePath} has no lockfile target`);
      }
      const packageEntry = lockfile.packages[evidencePath];
      if (!packageEntry || typeof packageEntry !== "object") {
        throw new Error(`Package ${packagePath} has no lockfile evidence at ${evidencePath}`);
      }
      const name = packageName(packagePath);
      const topLevel = packagePath === `node_modules/${name}`;
      const scope =
        topLevel && productionDirect.has(name)
          ? "production-direct"
          : topLevel && buildDirect.has(name)
            ? "build-direct"
            : packageEntry.dev === true
              ? "build-transitive"
              : "production-transitive";
      const declaredLicence =
        typeof packageEntry.license === "string" ? packageEntry.license.trim() : "";

      return {
        path: packagePath,
        name,
        version: packageEntry.version ?? null,
        scope,
        optional: packageEntry.optional === true,
        platform: {
          os: Array.isArray(packageEntry.os) ? [...packageEntry.os].sort() : [],
          cpu: Array.isArray(packageEntry.cpu) ? [...packageEntry.cpu].sort() : [],
        },
        dependencies: sortedObject(packageEntry.dependencies),
        optionalDependencies: sortedObject(packageEntry.optionalDependencies),
        peerDependencies: sortedObject(packageEntry.peerDependencies),
        integrity: packageEntry.integrity ?? null,
        licence: {
          declared: declaredLicence || null,
          status:
            declaredLicence && COMPATIBLE_LICENCES.has(declaredLicence)
              ? "policy-compatible"
              : declaredLicence
                ? "policy-incompatible"
                : "unknown",
          evidenceSource: `package-lock.json packages[${JSON.stringify(evidencePath)}].license`,
        },
      };
    });

  return {
    packageCount: packages.length,
    scopeCounts: {
      productionDirect: packages.filter(({ scope }) => scope === "production-direct").length,
      buildDirect: packages.filter(({ scope }) => scope === "build-direct").length,
      productionTransitive: packages.filter(({ scope }) => scope === "production-transitive")
        .length,
      buildTransitive: packages.filter(({ scope }) => scope === "build-transitive").length,
      optional: packages.filter(({ optional }) => optional).length,
    },
    packages,
  };
}

function sanitiseVia(via) {
  return (Array.isArray(via) ? via : []).map((item) =>
    typeof item === "string"
      ? item
      : {
          source: item.source ?? null,
          name: item.name ?? null,
          dependency: item.dependency ?? null,
          title: item.title ?? null,
          url: item.url ?? null,
          severity: item.severity ?? null,
          range: item.range ?? null,
        },
  );
}

function sanitiseFixAvailable(value) {
  if (typeof value === "boolean") return value;
  if (!value || typeof value !== "object") return false;
  return {
    name: value.name ?? null,
    version: value.version ?? null,
    isSemVerMajor: value.isSemVerMajor === true,
  };
}

export function sanitiseAuditReport(report) {
  if (!report || typeof report !== "object" || typeof report.vulnerabilities !== "object") {
    // A failed advisory request is still well-formed JSON, so the parse succeeds and only the
    // registry's own message says why. Without it the failure reads as a repository fault.
    const registryMessage = typeof report?.message === "string" ? report.message : null;
    throw new Error(
      registryMessage === null
        ? "npm audit did not return the expected JSON vulnerability report"
        : `npm audit did not return a vulnerability report; the registry said: ${registryMessage}`,
    );
  }

  return {
    auditReportVersion: report.auditReportVersion ?? null,
    vulnerabilities: Object.fromEntries(
      Object.entries(report.vulnerabilities)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, finding]) => [
          name,
          {
            name: finding.name ?? name,
            severity: finding.severity ?? null,
            isDirect: finding.isDirect === true,
            via: sanitiseVia(finding.via),
            effects: Array.isArray(finding.effects) ? [...finding.effects].sort() : [],
            range: finding.range ?? null,
            nodes: Array.isArray(finding.nodes) ? [...finding.nodes].sort() : [],
            fixAvailable: sanitiseFixAvailable(finding.fixAvailable),
          },
        ]),
    ),
    metadata: {
      vulnerabilities: sortedObject(report.metadata?.vulnerabilities),
      dependencies: sortedObject(report.metadata?.dependencies),
    },
  };
}

export function buildEvidence({ lockfileText, auditReport, auditExitCode, generatedAt }) {
  const inventory = inventoryFromLockfile(lockfileText);
  const licenceFailures = inventory.packages.filter(
    ({ licence }) => licence.status !== "policy-compatible",
  );
  const advisory = sanitiseAuditReport(auditReport);
  const vulnerabilityCount = Object.values(advisory.metadata.vulnerabilities).reduce(
    (total, count) => total + (Number.isInteger(count) ? count : 0),
    0,
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    lockfile: {
      path: "package-lock.json",
      sha256: hash(lockfileText),
      lockfileVersion: 3,
    },
    inventory,
    licencePolicy: {
      compatibleExpressions: [...COMPATIBLE_LICENCES].sort(),
      status: licenceFailures.length === 0 ? "pass" : "fail",
      failures: licenceFailures.map(({ path: packagePath, name, version, licence }) => ({
        path: packagePath,
        name,
        version,
        declared: licence.declared,
        status: licence.status,
      })),
    },
    advisory: {
      command: AUDIT_COMMAND,
      exitCode: auditExitCode,
      status: auditExitCode === 0 && vulnerabilityCount === 0 ? "pass" : "fail",
      report: advisory,
    },
  };
}

export function verifyEvidence({ evidence, lockfileText, now, maxAgeMs = DEFAULT_MAX_AGE_MS }) {
  const failures = [];
  if (evidence.schemaVersion !== SCHEMA_VERSION) failures.push("unsupported evidence schema");
  if (evidence.lockfile?.sha256 !== hash(lockfileText))
    failures.push("lockfile digest does not match");

  const expectedInventory = inventoryFromLockfile(lockfileText);
  if (JSON.stringify(evidence.inventory) !== JSON.stringify(expectedInventory)) {
    failures.push("dependency inventory does not match the exact lockfile graph");
  }
  const expectedLicenceStatus = expectedInventory.packages.some(
    ({ licence }) => licence.status !== "policy-compatible",
  )
    ? "fail"
    : "pass";

  const generatedAt = Date.parse(evidence.generatedAt);
  const currentTime = Date.parse(now);
  if (!Number.isFinite(generatedAt) || !Number.isFinite(currentTime)) {
    failures.push("evidence timestamp is invalid");
  } else if (generatedAt > currentTime || currentTime - generatedAt > maxAgeMs) {
    failures.push(`evidence is stale; maximum age is ${maxAgeMs}ms`);
  }

  if (
    evidence.licencePolicy?.status !== expectedLicenceStatus ||
    expectedLicenceStatus !== "pass"
  ) {
    failures.push("licence policy did not pass");
  }

  let expectedAdvisoryStatus = "fail";
  try {
    const report = sanitiseAuditReport(evidence.advisory?.report);
    const vulnerabilityCount = Object.values(report.metadata.vulnerabilities).reduce(
      (total, count) => total + (Number.isInteger(count) ? count : 0),
      0,
    );
    if (
      JSON.stringify(evidence.advisory?.command) === JSON.stringify(AUDIT_COMMAND) &&
      evidence.advisory?.exitCode === 0 &&
      vulnerabilityCount === 0
    ) {
      expectedAdvisoryStatus = "pass";
    }
  } catch {
    expectedAdvisoryStatus = "fail";
  }
  if (evidence.advisory?.status !== expectedAdvisoryStatus || expectedAdvisoryStatus !== "pass") {
    failures.push("package advisory audit did not pass");
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
  return evidence;
}

/**
 * Distinguishes the registry declining to answer from a real vulnerability report. Both arrive as
 * well-formed JSON, so only the absent report plus the error envelope separates them, and retrying
 * a real report would hide a finding.
 */
export function isRegistryUnavailable(report) {
  if (!report || typeof report !== "object") return false;
  if ("vulnerabilities" in report) return false;
  const message = typeof report.message === "string" ? report.message : "";
  // Only a timeout or a server-side status is worth waiting on. A permanent answer - an auth
  // failure, a bad request - would fail identically four times later, so it fails now with the
  // registry's own words rather than hiding behind a retry loop.
  return /\bnetwork timeout\b|\b5\d{2}\s/u.test(message);
}

function runAudit(cwd) {
  const result = spawnSync(AUDIT_COMMAND[0], AUDIT_COMMAND.slice(1), {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error("npm audit did not emit valid JSON; no evidence was written");
  }
  return { report, exitCode: result.status ?? 1 };
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function auditExactLockfile(cwd) {
  let attempt = 0;
  for (;;) {
    const outcome = runAudit(cwd);
    if (!isRegistryUnavailable(outcome.report) || attempt >= AUDIT_ATTEMPTS - 1) return outcome;
    sleepSync(AUDIT_BACKOFF_MS[Math.min(attempt, AUDIT_BACKOFF_MS.length - 1)]);
    attempt += 1;
  }
}

function argument(args, name) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1]) throw new Error(`${name} is required`);
  return args[index + 1];
}

function writeJsonAtomic(outputPath, value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, outputPath);
}

function main(args) {
  const [command] = args;
  const cwd = process.cwd();
  const lockfileText = readFileSync(path.join(cwd, "package-lock.json"), "utf8");
  if (command === "generate") {
    const outputPath = path.resolve(cwd, argument(args, "--output"));
    const audit = auditExactLockfile(cwd);
    const generatedAt = new Date().toISOString();
    const evidence = buildEvidence({
      lockfileText,
      auditReport: audit.report,
      auditExitCode: audit.exitCode,
      generatedAt,
    });
    verifyEvidence({ evidence, lockfileText, now: generatedAt });
    writeJsonAtomic(outputPath, evidence);
    console.log(`Release dependency evidence passed: ${outputPath}`);
    return;
  }
  if (command === "check") {
    const evidencePath = path.resolve(cwd, argument(args, "--evidence"));
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    verifyEvidence({ evidence, lockfileText, now: new Date().toISOString() });
    console.log(`Release dependency evidence is current: ${evidencePath}`);
    return;
  }
  throw new Error(
    "usage: dependency-evidence.mjs <generate --output PATH | check --evidence PATH>",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
