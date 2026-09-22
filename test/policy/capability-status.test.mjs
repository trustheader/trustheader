import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "vitest";

import { validateCapabilityStatus } from "../../scripts/policy/capability-status.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

async function createFixture({ overview } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "capability-status-"));
  await Promise.all([
    mkdir(path.join(root, "docs/architecture"), { recursive: true }),
    mkdir(path.join(root, "src/workers"), { recursive: true }),
    mkdir(path.join(root, "src/client"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      path.join(root, "docs/architecture/overview.md"),
      overview ??
        [
          '- Assessment orchestration is mounted by the daily processor schedule (`src/workers/processor.ts`). <span class="status-implemented">Implemented</span>',
          '- Authenticated console routes are mounted by the application shell (`src/client/app-shell.jsx`). <span class="status-implemented">Implemented</span>',
          '- Alert and digest delivery is mounted through the processor delivery adapter (`src/workers/processor.ts`). <span class="status-implemented">Implemented</span>',
          "",
        ].join("\n"),
    ),
    writeFile(
      path.join(root, "src/workers/processor.ts"),
      "await enqueueScheduledAssessments(env);\ncreateAlertChannelDelivery({});\n",
    ),
    writeFile(
      path.join(root, "src/client/app-shell.jsx"),
      'const assessmentRoute = route === "/assessments";\n',
    ),
  ]);
  return root;
}

test("accepts implemented claims when the corresponding mounted source is present", async () => {
  const root = await createFixture();
  try {
    await expect(validateCapabilityStatus(root)).resolves.toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts the published capability claims", async () => {
  await expect(validateCapabilityStatus(repositoryRoot)).resolves.toEqual([]);
});

test("rejects each planned claim while its mounted source remains present", async () => {
  const root = await createFixture({
    overview:
      '- Assessment orchestration is mounted by the daily processor schedule (`src/workers/processor.ts`). <span class="status-planned">Planned</span>\n- Authenticated console routes are mounted by the application shell (`src/client/app-shell.jsx`). <span class="status-planned">Planned</span>\n- Alert and digest delivery is mounted through the processor delivery adapter (`src/workers/processor.ts`). <span class="status-planned">Planned</span>\n',
  });
  try {
    await expect(validateCapabilityStatus(root)).resolves.toEqual([
      "Capability status policy: Assessment orchestration is marked planned although its mounted source evidence remains present.",
      "Capability status policy: Authenticated console is marked planned although its mounted source evidence remains present.",
      "Capability status policy: Alert and digest delivery is marked planned although its mounted source evidence remains present.",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
