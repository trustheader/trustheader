/* global process */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const datasetCheck = path.join(repositoryRoot, "scripts/policy/dataset-licences.mjs");
const temporaryRoots = [];

function metadataDigest(entry) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        status: entry.status,
        sourceUrls: entry.sourceUrls,
        checkedAt: entry.checkedAt,
        licence: entry.licence,
        acquisitionMode: entry.acquisitionMode,
        redistribution: entry.redistribution,
        consumers: entry.consumers,
      }),
    )
    .digest("hex");
}

function createFixture(overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-dataset-policy-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "docs/data-sources"), { recursive: true });
  mkdirSync(path.join(root, "src/data"), { recursive: true });
  mkdirSync(path.join(root, "test/fixtures"), { recursive: true });
  mkdirSync(path.join(root, "report-inbox"), { recursive: true });
  const data = overrides.data ?? '{"value":"public fixture"}\n';
  writeFileSync(path.join(root, "src/data/catalogue.json"), data);
  writeFileSync(path.join(root, "test/fixtures/parser.json"), '{"private":"excluded"}\n');
  writeFileSync(path.join(root, "report-inbox/operator.json"), '{"private":"excluded"}\n');
  const entry = {
    id: "catalogue",
    name: "Catalogue",
    status: "active",
    sourceUrls: ["https://example.invalid/catalogue"],
    checkedAt: "2026-08-20",
    licence: { spdx: "CC0-1.0", evidenceUrl: "https://example.invalid/licence" },
    acquisitionMode: "repository-bundled",
    redistribution: { verdict: "permitted", evidence: "Public-domain dedication recorded." },
    consumers: ["src/data/catalogue.json"],
    reviewedInputs: [
      {
        path: "src/data/catalogue.json",
        sha256: createHash("sha256")
          .update(overrides.reviewedData ?? data)
          .digest("hex"),
      },
    ],
    ...overrides.entry,
  };
  entry.reviewedMetadataSha256 = overrides.metadataDigest ?? metadataDigest(entry);
  writeFileSync(
    path.join(root, "docs/data-sources/inventory.json"),
    JSON.stringify({
      schemaVersion: 1,
      excludedScopes: ["e2e", "report-inbox", "test"],
      entries: [entry],
    }),
  );
  return root;
}

function runPolicy(root) {
  try {
    return execFileSync(process.execPath, [datasetCheck, root], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return error.stderr;
  }
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("dataset licence policy", () => {
  it("accepts reviewed shipped data while excluding test and operator material", () => {
    expect(runPolicy(createFixture())).toContain("Dataset licence check passed.");
  });

  it("fails when a reviewed acquisition input changes", () => {
    expect(
      runPolicy(
        createFixture({
          data: '{"source":"replacement"}\n',
          reviewedData: '{"source":"reviewed"}\n',
        }),
      ),
    ).toContain("changed since licence review");
  });

  it("fails when acquisition metadata changes without a recorded review", () => {
    const baseline = {
      status: "active",
      sourceUrls: ["https://example.invalid/catalogue"],
      checkedAt: "2026-08-20",
      licence: { spdx: "CC0-1.0", evidenceUrl: "https://example.invalid/licence" },
      acquisitionMode: "repository-bundled",
      redistribution: { verdict: "permitted", evidence: "Public-domain dedication recorded." },
      consumers: ["src/data/catalogue.json"],
    };
    expect(
      runPolicy(
        createFixture({
          entry: { acquisitionMode: "runtime-fetch" },
          metadataDigest: metadataDigest(baseline),
        }),
      ),
    ).toContain("metadata changed since review");
  });

  it("blocks active data with unknown or incompatible redistribution terms", () => {
    const output = runPolicy(
      createFixture({
        entry: {
          licence: { spdx: "NOASSERTION", evidenceUrl: "https://example.invalid/terms" },
          redistribution: { verdict: "blocked", evidence: "Terms do not permit redistribution." },
        },
      }),
    );
    expect(output).toContain("active data cannot have unknown licence terms");
    expect(output).toContain(
      "active data must have a permitted or conditional redistribution verdict",
    );
  });

  it("fails when a bundled data file is not assigned to the reviewed inventory", () => {
    const root = createFixture();
    writeFileSync(path.join(root, "src/data/unreviewed.csv"), "unreviewed\n");
    expect(runPolicy(root)).toContain(
      "shipped data file src/data/unreviewed.csv is not assigned to a reviewed dataset",
    );
  });

  it("fails when a substantial literal dataset is embedded directly in TypeScript", () => {
    const root = createFixture();
    writeFileSync(
      path.join(root, "src/data/unreviewed.ts"),
      `export const ranges = [\n${Array.from({ length: 12 }, (_, index) => `  "192.0.2.${index}",`).join("\n")}\n];\n`,
    );

    expect(runPolicy(root)).toContain(
      "source-embedded dataset candidate src/data/unreviewed.ts is not assigned to a reviewed dataset",
    );
  });

  it("fails for a small asserted literal dataset embedded directly in TypeScript", () => {
    const root = createFixture();
    writeFileSync(
      path.join(root, "src/data/unreviewed.ts"),
      'export const referenceData = ["restricted-value"] as const;\n',
    );

    expect(runPolicy(root)).toContain(
      "source-embedded dataset candidate src/data/unreviewed.ts is not assigned to a reviewed dataset",
    );
  });

  it("rejects non-canonical reviewed input paths", () => {
    const data = '{"value":"public fixture"}\n';
    const output = runPolicy(
      createFixture({
        entry: {
          reviewedInputs: [
            {
              path: "src/data/./catalogue.json",
              sha256: createHash("sha256").update(data).digest("hex"),
            },
          ],
        },
      }),
    );

    expect(output).toContain("is outside the shipped-data inventory");
  });

  it("records a directory reviewed input as a policy failure", () => {
    const output = runPolicy(
      createFixture({
        entry: {
          reviewedInputs: [
            {
              path: "src/data",
              sha256: "a".repeat(64),
            },
          ],
        },
      }),
    );

    expect(output).toContain("must identify a file");
    expect(output).not.toContain("EISDIR");
  });
});
