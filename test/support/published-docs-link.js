import { readFileSync, statSync } from "node:fs";
import { expect } from "vitest";

const navigation = readFileSync(new URL("../../docs.toml", import.meta.url), "utf8")
  .split("[[site.nav]]")
  .slice(1)
  .join("");

const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const publishedRoot = readme.match(/\[Browse the documentation\]\((https:\/\/[^)]+)\)/u)?.[1];

export function expectPublishedDocsLink(markup, page) {
  expect(publishedRoot, "README link to the documentation home").toBeDefined();
  // The documentation site's directory URLs come from its Markdown source tree.
  const path = page === "index.md" ? "/" : `/${page.slice(0, -3)}/`;
  const url = new URL(path, publishedRoot).href;
  const link = markup.match(/<a\b[^>]*>/gu)?.find((anchor) => anchor.includes(` href="${url}"`));
  expect(link, `Missing link to published documentation: ${path}`).toBeDefined();
  expect(link).toContain(' target="_blank"');
  expect(link).toContain(' rel="noreferrer"');
  expect(navigation).toContain(`"${page}"`);
  expect(statSync(new URL(`../../docs/${page}`, import.meta.url)).isFile()).toBe(true);
}
