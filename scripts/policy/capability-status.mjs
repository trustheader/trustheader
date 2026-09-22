import { readFile } from "node:fs/promises";
import path from "node:path";

const OVERVIEW_PATH = "docs/architecture/overview.md";

const CLAIMS = [
  {
    name: "Assessment orchestration",
    source: "src/workers/processor.ts",
    mounted: /await\s+enqueueScheduledAssessments\(env\)/u,
  },
  {
    name: "Authenticated console",
    source: "src/client/app-shell.jsx",
    mounted: /route\s*===\s*["']\/assessments/u,
  },
  {
    name: "Alert and digest delivery",
    source: "src/workers/processor.ts",
    mounted: /createAlertChannelDelivery\s*\(/u,
  },
];

function claimBlock(overview, name) {
  const start = overview.indexOf(`- ${name}`);
  if (start === -1) return "";
  const next = overview.indexOf("\n- ", start + 1);
  return overview.slice(start, next === -1 ? undefined : next);
}

/**
 * Keep published capability badges aligned with mounted source seams. This is
 * deliberately narrow: it protects the three claims whose implementation is
 * independently reachable without asserting that every documented feature is
 * complete.
 */
export async function validateCapabilityStatus(root) {
  const overviewPath = path.join(root, OVERVIEW_PATH);
  const overview = await readFile(overviewPath, "utf8");
  const sourceByPath = new Map(
    await Promise.all(
      [...new Set(CLAIMS.map(({ source }) => source))].map(async (source) => [
        source,
        await readFile(path.join(root, source), "utf8"),
      ]),
    ),
  );
  const failures = [];

  for (const claim of CLAIMS) {
    const source = sourceByPath.get(claim.source);
    if (!claim.mounted.test(source)) continue;

    const block = claimBlock(overview, claim.name);
    if (block.includes('class="status-implemented"')) continue;
    if (block.includes('class="status-planned"')) {
      failures.push(
        `Capability status policy: ${claim.name} is marked planned although its mounted source evidence remains present.`,
      );
    } else {
      failures.push(
        `Capability status policy: ${claim.name} must be marked implemented while its mounted source evidence remains present.`,
      );
    }
  }

  return failures;
}
