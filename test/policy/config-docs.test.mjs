import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "vitest";

import { validateConfigurationDocumentation } from "../../scripts/policy/config-docs.mjs";

async function createFixture({ documentation = "", source = "" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "config-docs-"));
  await Promise.all([
    mkdir(path.join(root, "docs/operations"), { recursive: true }),
    mkdir(path.join(root, "src"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      path.join(root, "wrangler.jsonc"),
      JSON.stringify({ env: { app: { vars: { DECLARED_VALUE: "placeholder" } } } }),
    ),
    writeFile(
      path.join(root, "docs/operations/configuration.md"),
      [
        "| Key | Purpose |",
        "| --- | --- |",
        "| `DEMO_MODE` | optional |",
        "| `RAW_ARCHIVE_RETENTION_DAYS` | optional |",
        documentation,
        "",
        "| Declarations | Source reader |",
        "| --- | --- |",
        "| `DEMO_MODE`, `RAW_ARCHIVE_RETENTION_DAYS`, `DECLARED_VALUE` | `src/app.ts` |",
      ].join("\n"),
    ),
    writeFile(
      path.join(root, "src/app.ts"),
      `void env.DEMO_MODE; void env.RAW_ARCHIVE_RETENTION_DAYS; ${source}`,
    ),
  ]);
  return root;
}

test("fails when a deployed variable has no documentation row", async () => {
  const root = await createFixture({ source: "void env.DECLARED_VALUE;" });
  try {
    expect(await validateConfigurationDocumentation(root)).toEqual([
      "Configuration documentation: deployed declaration is undocumented: DECLARED_VALUE.",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not accept source-reader evidence as the documentation row", async () => {
  const root = await createFixture({ source: "void env.DECLARED_VALUE;" });
  try {
    expect(await validateConfigurationDocumentation(root)).toEqual([
      "Configuration documentation: deployed declaration is undocumented: DECLARED_VALUE.",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails when a configuration documentation row names a removed declaration", async () => {
  const root = await createFixture({
    documentation: "| `REMOVED_VALUE` | obsolete |",
    source: "void env.DECLARED_VALUE;",
  });
  try {
    expect(await validateConfigurationDocumentation(root)).toEqual([
      "Configuration documentation: deployed declaration is undocumented: DECLARED_VALUE.",
      "Configuration documentation: documentation row is stale: REMOVED_VALUE.",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
