import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ALERT_UID_PATTERN_SOURCE, validateAlertUids } from "../../scripts/policy/alert-uids.mjs";

const temporaryRoots = [];

function createFixture(uid, templateUid = "dmarc-ingest-no-report") {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-alert-uids-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "src/observability"), { recursive: true });
  writeFileSync(
    path.join(root, "src/observability/alerts.ts"),
    `export const NO_REPORT_ALERT_TEMPLATE = { uid: ${JSON.stringify(templateUid)} };
     export const STATIC_ALERT = { uid: ${JSON.stringify(uid)} };\n`,
  );
  writeFileSync(
    path.join(root, "src/observability/telemetry.ts"),
    "const SUBJECT_KEY_PATTERN = /^[0-9a-f]{16}$/u;\n",
  );
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("alert UID policy", () => {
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

  it("accepts the current 39-character derived no-report UID", async () => {
    await expect(
      validateAlertUids(createFixture("valid-static", "dmarc-ingest-no-report")),
    ).resolves.toEqual([]);
  });

  it("rejects a derived no-report UID over the platform bound", async () => {
    await expect(
      validateAlertUids(createFixture("valid-static", "x".repeat(24))),
    ).resolves.toContain(
      "Alert UID policy: derived no-report UID is 41 characters (24 template + 1 separator + 16 domain key); platform maximum is 40.",
    );
  });
});
