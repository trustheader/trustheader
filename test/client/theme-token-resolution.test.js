import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * A Tailwind colour utility whose token is not in the theme is not an error: Tailwind simply does
 * not generate the class, so the element renders with no colour and nothing anywhere reports it.
 * Four of these shipped, and every one was on the *positive* branch of a conditional - the healthy
 * callout, the observed receipt - which is exactly why nobody noticed. The failing state was always
 * the one that got looked at.
 *
 * So this asserts every colour-position utility in the console resolves to a token the installed
 * theme actually defines.
 */

const require = createRequire(import.meta.url);
// fileURLToPath, not URL.pathname: a checkout under a path containing a space arrives
// percent-encoded, readdirSync throws, and a test that scans nothing would otherwise pass.
const CLIENT_DIR = fileURLToPath(new URL("../../src/client/", import.meta.url));
const FEATURES_DIR = fileURLToPath(new URL("../../src/features/", import.meta.url));

/** Utility prefixes whose suffix names a colour token. */
const COLOUR_PREFIXES = ["text", "border", "bg", "fill", "stroke", "ring", "divide", "outline"];

/**
 * Suffixes these prefixes accept that are NOT colours: font sizes, border widths and sides, layout
 * keywords. Kept explicit rather than pattern-matched so a new non-colour utility fails loudly here
 * and gets classified deliberately, instead of being waved through by a clever regex.
 */
const NON_COLOUR_SUFFIXES = new Set([
  // font sizes
  "2xs",
  "xs",
  "sm",
  "base",
  "lg",
  "xl",
  "2xl",
  "3xl",
  // alignment and decoration
  "left",
  "right",
  "center",
  "justify",
  "start",
  "end",
  "wrap",
  "nowrap",
  "balance",
  "pretty",
  "ellipsis",
  "clip",
  "transparent",
  "current",
  "inherit",
  "none",
  // box/overflow/transform keywords that share a prefix
  "box",
  "border",
  "content",
  "overflow",
  "transform",
  "collapse",
  "separate",
  "solid",
  "dashed",
  "dotted",
  "double",
  "hidden",
  "visible",
  "underline",
  "offset",
  "decoration",
  "color",
  "align",
  "top",
  "bottom",
  "radius",
]);

/** Border sides and widths: `border-l-2`, `border-t`, `divide-y`, `border-0`. */
const SIDE_OR_WIDTH = /^(?:[xytrbsel]|[0-9]+|[xytrbsel]-[0-9]+|offset-[0-9]+|[0-9]+\.[0-9]+)$/u;

/**
 * Every `--<group>-<name>` custom property the installed theme defines, grouped by prefix. Read
 * from the same specifiers console.css imports, rather than a checked-in copy, so a dependency bump
 * that drops a token fails here instead of silently blanking a surface.
 */
function themeTokens() {
  const colour = new Set();
  const fontSize = new Set();
  // Only `@m7kni/ui/theme.css` (`@theme inline`) defines Tailwind utility tokens.
  // Raw CSS variables in `tokens.css` (like `--color-border-strong`) do NOT generate utilities.
  const css = readFileSync(require.resolve("@m7kni/ui/theme.css"), "utf8");
  for (const match of css.matchAll(/--color-([a-z0-9-]+)\s*:/gu)) colour.add(match[1]);
  // `--text-lg` sets a size; `--text-lg--line-height` is its companion, not a separate size.
  for (const match of css.matchAll(/--text-([a-z0-9-]+?)\s*:/gu)) {
    if (!match[1].includes("--")) fontSize.add(match[1]);
  }
  return { colour, fontSize };
}

function clientSourceFiles(dir = CLIENT_DIR, found = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      clientSourceFiles(path, found);
      continue;
    }
    // .ts/.tsx too: the console is mid-migration, and a utility in a future .tsx component would
    // otherwise be invisible to this check.
    if (/\.(?:jsx?|tsx?)$/u.test(name)) found.push(path);
  }
  return found;
}

/**
 * Collect `(prefix)-(suffix)` occurrences that sit in a colour position. An opacity modifier
 * (`ring-accent/26`) names the same token, so the slash and anything after it is dropped.
 */
function colourUtilitiesIn(source, fontSize = new Set()) {
  const used = new Map();
  // The lookbehind keeps `--color-border-default`, read as a CSS variable in chart.jsx, from
  // looking like a `border-default` utility.
  const pattern = new RegExp(
    `(?<![-a-z])(${COLOUR_PREFIXES.join("|")})-([a-z][a-z0-9-]*)(?:/[0-9]+)?\\b`,
    "gu",
  );
  for (const [, prefix, suffix] of source.matchAll(pattern)) {
    if (NON_COLOUR_SUFFIXES.has(suffix) || SIDE_OR_WIDTH.test(suffix)) continue;
    // `text-md` is a font size in this theme, not a colour. Taken from the theme's own `--text-*`
    // tokens rather than a hand-kept list, so adding a size upstream cannot fail this check.
    if (prefix === "text" && fontSize.has(suffix)) continue;
    // `border-l-2` reaches here as suffix `l-2`; `text-underline-offset` as `underline-offset`.
    if (suffix.split("-").every((part) => NON_COLOUR_SUFFIXES.has(part) || /^[0-9]+$/u.test(part)))
      continue;
    used.set(suffix, `${prefix}-${suffix}`);
  }
  return used;
}

describe("console theme tokens", () => {
  const { colour, fontSize } = themeTokens();

  it("reads a populated token set from the installed theme", () => {
    // Guards the assertion below: an empty set would make every colour utility vacuously valid.
    expect(colour.size).toBeGreaterThan(20);
    expect(colour.has("ok")).toBe(true);
    expect(colour.has("fail")).toBe(true);
    expect(fontSize.has("md")).toBe(true);
  });

  it("uses no colour utility the theme does not define", () => {
    const unresolved = [];
    for (const dir of [CLIENT_DIR, FEATURES_DIR]) {
      for (const path of clientSourceFiles(dir)) {
        const source = readFileSync(path, "utf8");
        for (const [suffix, utility] of colourUtilitiesIn(source, fontSize)) {
          if (colour.has(suffix)) continue;
          unresolved.push(`${path.slice(dir.length)}: ${utility}`);
        }
      }
    }
    expect(unresolved).toEqual([]);
  });

  it("rejects a colour utility that names no token", () => {
    // The exact shape of the four that shipped, so the check above cannot rot into a no-op.
    const found = colourUtilitiesIn(
      'className={cond ? "border-warn" : "border-success"}',
      fontSize,
    );
    expect(found.get("success")).toBe("border-success");
    expect(colour.has("success")).toBe(false);
  });

  it("does not mistake a font size or border width for a colour", () => {
    const found = colourUtilitiesIn(
      'className="border-l-2 text-sm text-md text-2xs border-y ring-offset-2"',
      fontSize,
    );
    expect([...found.keys()]).toEqual([]);
  });
});
