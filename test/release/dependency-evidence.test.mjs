import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildEvidence,
  inventoryFromLockfile,
  isRegistryUnavailable,
  sanitiseAuditReport,
  verifyEvidence,
} from "../../scripts/release/dependency-evidence.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cleanAudit = {
  auditReportVersion: 2,
  vulnerabilities: {},
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
    dependencies: { prod: 1, dev: 1, optional: 1, peer: 0, peerOptional: 0, total: 3 },
  },
};

function fixtureLockfile({ licence = "MIT", version = "1.0.0" } = {}) {
  return `${JSON.stringify({
    name: "fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "fixture",
        version: "1.0.0",
        dependencies: { runtime: "1.0.0" },
        devDependencies: { builder: "1.0.0" },
      },
      "node_modules/runtime": {
        version,
        license: licence,
        dependencies: { nested: "1.0.0" },
        integrity: "sha512-runtime",
      },
      "node_modules/builder": { version: "1.0.0", license: "Apache-2.0", dev: true },
      "node_modules/runtime/node_modules/nested": {
        version: "1.0.0",
        license: "MIT",
        optional: true,
        os: ["darwin"],
        cpu: ["arm64"],
      },
    },
  })}\n`;
}

function evidence(lockfileText, generatedAt = "2026-08-22T08:00:00.000Z") {
  return buildEvidence({
    lockfileText,
    auditReport: cleanAudit,
    auditExitCode: 0,
    generatedAt,
  });
}

describe("exact-lockfile release dependency evidence", () => {
  it("distinguishes production and build dependency closure in the exact inventory", () => {
    const inventory = inventoryFromLockfile(fixtureLockfile());

    expect(inventory.scopeCounts).toEqual({
      productionDirect: 1,
      buildDirect: 1,
      productionTransitive: 1,
      buildTransitive: 0,
      optional: 1,
    });
    expect(inventory.packages[2]).toMatchObject({
      path: "node_modules/runtime/node_modules/nested",
      name: "nested",
      scope: "production-transitive",
      optional: true,
      platform: { os: ["darwin"], cpu: ["arm64"] },
      licence: {
        declared: "MIT",
        status: "policy-compatible",
        evidenceSource:
          'package-lock.json packages["node_modules/runtime/node_modules/nested"].license',
      },
    });
  });

  it("surfaces the registry's own message when the advisory endpoint fails", () => {
    // npm answers a failed advisory request with valid JSON carrying no vulnerability report. The
    // generic "expected report" message reads as a repository fault and sent a whole run chasing a
    // service outage, so the registry's own words have to reach the operator.
    expect(() =>
      sanitiseAuditReport({
        message: "network timeout at: https://registry.example.invalid/bulk",
        error: { summary: "", detail: "" },
      }),
    ).toThrow(/network timeout at: https:\/\/registry\.example\.invalid\/bulk/u);
  });

  it("treats a registry error envelope as retryable and a real report as final", () => {
    // The advisory endpoint flaps between a 503 and a timeout, and both answers are well-formed
    // JSON carrying no vulnerabilities. Retrying those is the difference between a red gate and a
    // green one; retrying a real report would hide a finding, so the two must not be conflated.
    expect(
      isRegistryUnavailable({ message: "503 Service Unavailable - POST https://registry.invalid" }),
    ).toBe(true);
    expect(isRegistryUnavailable({ message: "network timeout at: https://registry.invalid" })).toBe(
      true,
    );
    expect(isRegistryUnavailable(cleanAudit)).toBe(false);
    expect(isRegistryUnavailable({ auditReportVersion: 2, vulnerabilities: { runtime: {} } })).toBe(
      false,
    );
    expect(isRegistryUnavailable({ auditReportVersion: 2, vulnerabilities: null })).toBe(false);
    expect(
      isRegistryUnavailable({ message: "401 Unauthorized - POST https://registry.invalid" }),
    ).toBe(false);
  });

  it("fails closed on unknown and unreviewed licence expressions", () => {
    const unknown = evidence(fixtureLockfile({ licence: "" }));
    const unreviewed = evidence(fixtureLockfile({ licence: "Proprietary" }));

    expect(unknown.licencePolicy.failures[0]).toMatchObject({ status: "unknown", declared: null });
    expect(unreviewed.licencePolicy.failures[0]).toMatchObject({
      status: "policy-incompatible",
      declared: "Proprietary",
    });
    expect(() =>
      verifyEvidence({
        evidence: unreviewed,
        lockfileText: fixtureLockfile({ licence: "Proprietary" }),
        now: "2026-08-22T08:01:00.000Z",
      }),
    ).toThrow("licence policy did not pass");
  });

  it("resolves licence and version evidence for a lockfile local-package link", () => {
    const lockfile = JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": {
          name: "fixture",
          version: "1.0.0",
          dependencies: { parser: "file:vendor/parser" },
        },
        "node_modules/parser": { resolved: "vendor/parser", link: true },
        "vendor/parser": { version: "2.0.0-local.1", license: "MIT-0" },
      },
    });

    expect(inventoryFromLockfile(lockfile).packages).toEqual([
      expect.objectContaining({
        name: "parser",
        version: "2.0.0-local.1",
        scope: "production-direct",
        licence: {
          declared: "MIT-0",
          status: "policy-compatible",
          evidenceSource: 'package-lock.json packages["vendor/parser"].license',
        },
      }),
    ]);
  });

  it("rejects stale evidence even when its licence and advisory results passed", () => {
    const lockfileText = fixtureLockfile();

    expect(() =>
      verifyEvidence({
        evidence: evidence(lockfileText, "2026-08-20T08:00:00.000Z"),
        lockfileText,
        now: "2026-08-22T08:00:00.000Z",
      }),
    ).toThrow("evidence is stale");
  });

  it("rejects evidence after any exact dependency graph or version drift", () => {
    const original = fixtureLockfile();
    const changed = fixtureLockfile({ version: "1.0.1" });

    expect(() =>
      verifyEvidence({
        evidence: evidence(original),
        lockfileText: changed,
        now: "2026-08-22T08:01:00.000Z",
      }),
    ).toThrow("lockfile digest does not match");
  });

  it("recomputes the licence verdict instead of trusting a stored pass label", () => {
    const lockfileText = fixtureLockfile({ licence: "Proprietary" });
    const tampered = evidence(lockfileText);
    tampered.licencePolicy.status = "pass";

    expect(() =>
      verifyEvidence({
        evidence: tampered,
        lockfileText,
        now: "2026-08-22T08:01:00.000Z",
      }),
    ).toThrow("licence policy did not pass");
  });

  it("preserves advisory findings and refuses to pass them", () => {
    const lockfileText = fixtureLockfile();
    const audit = structuredClone(cleanAudit);
    audit.vulnerabilities.runtime = {
      name: "runtime",
      severity: "high",
      isDirect: true,
      via: [{ source: 1234, name: "runtime", title: "Example advisory", severity: "high" }],
      effects: [],
      range: "<1.0.1",
      nodes: ["node_modules/runtime"],
      fixAvailable: true,
    };
    audit.metadata.vulnerabilities.high = 1;
    audit.metadata.vulnerabilities.total = 1;
    const result = buildEvidence({
      lockfileText,
      auditReport: audit,
      auditExitCode: 1,
      generatedAt: "2026-08-22T08:00:00.000Z",
    });

    expect(result.advisory.report.vulnerabilities.runtime).toMatchObject({
      severity: "high",
      nodes: ["node_modules/runtime"],
    });
    expect(() =>
      verifyEvidence({
        evidence: result,
        lockfileText,
        now: "2026-08-22T08:01:00.000Z",
      }),
    ).toThrow("package advisory audit did not pass");
  });

  it("retains only public advisory fields in the machine-readable artifact", () => {
    const audit = structuredClone(cleanAudit);
    audit.vulnerabilities.runtime = {
      name: "runtime",
      severity: "low",
      via: [],
      effects: [],
      range: "*",
      nodes: ["node_modules/runtime"],
      fixAvailable: {
        name: "runtime",
        version: "1.0.1",
        isSemVerMajor: false,
        credential: "must-not-survive",
      },
      credential: "must-not-survive",
    };
    const result = buildEvidence({
      lockfileText: fixtureLockfile(),
      auditReport: audit,
      auditExitCode: 1,
      generatedAt: "2026-08-22T08:00:00.000Z",
    });

    expect(JSON.stringify(result)).not.toContain("must-not-survive");
    expect(result.advisory.report.vulnerabilities.runtime.fixAvailable).toEqual({
      name: "runtime",
      version: "1.0.1",
      isSemVerMajor: false,
    });
  });

  it("covers every resolved package in the repository lockfile", () => {
    const lockfileText = readFileSync(path.join(repositoryRoot, "package-lock.json"), "utf8");
    const expectedPackageCount = Object.keys(JSON.parse(lockfileText).packages).filter(
      (packagePath) => packagePath.startsWith("node_modules/"),
    ).length;
    const inventory = inventoryFromLockfile(lockfileText);

    expect(inventory.packageCount).toBeGreaterThan(0);
    expect(inventory.packageCount).toBe(expectedPackageCount);
    expect(
      inventory.packages.filter(({ licence }) => licence.status !== "policy-compatible"),
    ).toEqual([]);
  });
});
