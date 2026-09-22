import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { validateDocsNavigation } from "../../scripts/policy/docs-nav.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const temporaryRoots = [];

function writeFixture({ exclude = [], nav = ["index.md"], pages = ["index.md"] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-docs-nav-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "docs"), { recursive: true });
  for (const page of pages) {
    const target = path.join(root, "docs", page);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `# ${page}\n`);
  }
  writeFileSync(
    path.join(root, "docs.toml"),
    `[site]\nexclude = [${exclude.map((pattern) => JSON.stringify(pattern)).join(", ")}]\n\n[[site.nav]]\nHome = ${JSON.stringify(nav[0] ?? "index.md")}\n${nav
      .slice(1)
      .map(
        (target, index) =>
          `\n[[site.nav]]\nSection${index + 1} = [{ Page = ${JSON.stringify(target)} }]\n`,
      )
      .join("")}`,
  );
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("documentation navigation policy", () => {
  it("accepts every current documentation page", async () => {
    await expect(validateDocsNavigation(repositoryRoot)).resolves.toEqual([]);
  });

  it("rejects a documentation page that is neither navigated nor excluded", async () => {
    const root = writeFixture({ pages: ["index.md", "operators/orphan.md"] });

    await expect(validateDocsNavigation(root)).resolves.toEqual([
      "Documentation navigation policy: docs/operators/orphan.md is neither reachable from site.nav nor excluded.",
    ]);
  });

  it("rejects a navigation target that does not exist", async () => {
    const root = writeFixture({ nav: ["index.md", "operators/missing.md"] });

    await expect(validateDocsNavigation(root)).resolves.toEqual([
      "Documentation navigation policy: site.nav target operators/missing.md does not exist under docs/.",
    ]);
  });
});

/*
 * Deliberate scope limits: TOML syntax validity and Markdown cross-link validity
 * remain the strict documentation build's responsibility. This policy owns only
 * the repository-specific direct-nav and explicit-exclusion inventory contract.
 */
