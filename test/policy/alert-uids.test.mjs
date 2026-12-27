import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ALERT_UID_PATTERN_SOURCE, validateAlertUids } from "../../scripts/policy/alert-uids.mjs";

const temporaryRoots = [];

function createFixture(uid) {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-alert-uids-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "src/observability"), { recursive: true });
  writeFileSync(
    path.join(root, "src/observability/alerts.ts"),
    `export const STATIC_ALERT = { uid: ${JSON.stringify(uid)} };\n`,
  );
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("alert UID policy", () => {
  it("accepts a static UID within the platform bound and pattern", async () => {
    await expect(validateAlertUids(createFixture("valid-static"))).resolves.toEqual([]);
  });

  it("rejects a static UID one character over the platform bound", async () => {
    await expect(validateAlertUids(createFixture("a".repeat(41)))).resolves.toContain(
      `Alert UID policy: static UID ${JSON.stringify("a".repeat(41))} is 41 characters; platform maximum is 40.`,
    );
  });

  it("rejects a static UID outside the platform character pattern", async () => {
    await expect(validateAlertUids(createFixture("invalid.uid"))).resolves.toContain(
      `Alert UID policy: static UID "invalid.uid" does not match ${ALERT_UID_PATTERN_SOURCE}.`,
    );
  });
});
