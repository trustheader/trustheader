import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { slugifyHeading, validateDocsNavigation } from "../../scripts/policy/docs-nav.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const temporaryRoots = [];

function writeFixture({ exclude = [], nav = ["index.md"], pages = ["index.md"] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-docs-nav-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "docs"), { recursive: true });
  for (const page of pages) {
    const [relativePath, content] = Array.isArray(page) ? page : [page, `# ${page}\n`];
    const target = path.join(root, "docs", relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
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
  it("accepts every current documentation page and its local links", async () => {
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

  it("slugifies headings with Python-Markdown and Zensical rules", () => {
    expect(slugifyHeading("Microsoft 365 / Exchange Online")).toBe("microsoft-365-exchange-online");
    expect(slugifyHeading("Series cap / kill switch")).toBe("series-cap-kill-switch");
    expect(slugifyHeading("Using `wrangler.jsonc` (v1)")).toBe("using-wranglerjsonc-v1");
    expect(slugifyHeading("A <em<em>>x</em>")).toBe("a-x");
  });

  it("rejects relative links that escape docs/", async () => {
    const root = writeFixture({
      nav: ["index.md", "operators/guide.md"],
      pages: [
        "index.md",
        [
          "operators/guide.md",
          "# Guide\n\nSee [changelog](../../CHANGELOG.md#v0390) and [source](../../src/index.ts).\n",
        ],
      ],
    });

    await expect(validateDocsNavigation(root)).resolves.toEqual([
      'Documentation link policy: docs/operators/guide.md:3: relative link "../../CHANGELOG.md#v0390" escapes docs/.',
      'Documentation link policy: docs/operators/guide.md:3: relative link "../../src/index.ts" escapes docs/.',
    ]);
  });

  it("rejects broken local .md#anchor targets including GitHub double-hyphen slugs", async () => {
    const root = writeFixture({
      nav: ["index.md", "data-sources/setup.md", "operators/analysis.md"],
      pages: [
        "index.md",
        ["operators/analysis.md", "# Analysis\n\n## Microsoft 365 / Exchange Online\n\nDetails.\n"],
        [
          "data-sources/setup.md",
          "# Setup\n\nSee [bad](../operators/analysis.md#microsoft-365--exchange-online) and [good](../operators/analysis.md#microsoft-365-exchange-online).\n",
        ],
      ],
    });

    await expect(validateDocsNavigation(root)).resolves.toEqual([
      'Documentation link policy: docs/data-sources/setup.md:3: broken anchor "../operators/analysis.md#microsoft-365--exchange-online" (heading #microsoft-365--exchange-online not found in docs/operators/analysis.md).',
    ]);
  });

  it("ignores external links and links inside code blocks or inline code", async () => {
    const root = writeFixture({
      nav: ["index.md", "operators/guide.md"],
      pages: [
        "index.md",
        [
          "operators/guide.md",
          [
            "# Guide",
            "",
            "## Repeated",
            "## Repeated",
            "",
            "Valid: [first](#repeated), [second](#repeated_1), [external](https://example.invalid/x).",
            "Inline code: `[ignored](../../CHANGELOG.md)`.",
            "",
            "```md",
            "[also ignored](../../src/app.ts)",
            "```",
            "",
          ].join("\n"),
        ],
      ],
    });

    await expect(validateDocsNavigation(root)).resolves.toEqual([]);
  });

  it("rejects links to missing or excluded pages", async () => {
    const root = writeFixture({
      exclude: ["private.md"],
      nav: ["index.md"],
      pages: [
        ["index.md", "# Home\n\nSee [missing](nope.md) and [excluded](private.md).\n"],
        "private.md",
      ],
    });

    await expect(validateDocsNavigation(root)).resolves.toEqual([
      'Documentation link policy: docs/index.md:3: link "nope.md" targets missing page docs/nope.md.',
      'Documentation link policy: docs/index.md:3: link "private.md" targets excluded path docs/private.md.',
    ]);
  });
});
