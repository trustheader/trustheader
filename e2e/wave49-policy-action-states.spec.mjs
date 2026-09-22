import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

for (const theme of ["light", "dark"]) {
  test(`policy action results render without service writes in ${theme}`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
    let approved = false;
    let restored = false;
    let verified = false;
    /** @type {string[]} */
    const mutations = [];
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      let data;
      if (request.method() !== "GET") {
        mutations.push(`${request.method()} ${path}`);
        if (
          request.method() === "POST" &&
          path === "/api/v1/pending-changes/synthetic-change/approve"
        ) {
          approved = true;
          data = {};
        } else if (
          request.method() === "POST" &&
          path === "/api/v1/managed-records/synthetic-record/restore"
        ) {
          expect(request.postDataJSON()).toMatchObject({
            confirm: true,
            expectedCurrentValues: ["synthetic-current"],
          });
          restored = true;
          data = {};
        } else if (request.method() === "POST" && path === "/api/v1/lockdown/verify") {
          verified = true;
          data = lockdownGuide(true);
        } else {
          await route.abort();
          return;
        }
      } else if (path === "/api/v1/pending-changes") {
        data = { changes: [pendingChange(approved)] };
      } else if (path === "/api/v1/managed-records") {
        data = { policyDomain: "synthetic.invalid", records: restored ? [] : [managedRecord()] };
      } else if (path === "/api/v1/lockdown") {
        data = lockdownGuide(verified);
      } else {
        await route.continue();
        return;
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
      });
    });

    await page.goto("/pending-changes", { waitUntil: "domcontentloaded" });
    const pending = page.locator('[data-screen="pending-changes"]');
    await pending.getByRole("button", { name: "Review change for synthetic-record" }).click();
    const review = pending.locator("#pending-change-review");
    await expect(review).toBeFocused();
    await measure(review);
    await review.getByRole("button", { name: "Approve and apply" }).click();
    await expect(pending.locator('[data-pending-change="synthetic-change"]')).toContainText(
      "applied",
    );
    await expect(pending.getByRole("button", { name: "Approve and apply" })).toHaveCount(0);
    await measure(pending);

    await page.goto("/domains/synthetic.invalid/managed-records", {
      waitUntil: "domcontentloaded",
    });
    const managed = page.locator('[data-screen="domain-managed-records"]');
    await managed.getByRole("button", { name: "Restore known-good value" }).click();
    const confirmation = managed.getByRole("alertdialog");
    await expect(confirmation).toBeFocused();
    await measure(confirmation);
    await confirmation.getByRole("button", { name: "Confirm restore" }).click();
    await expect(managed.locator('[data-restore-status="restored"]')).toBeFocused();
    await expect(managed.getByRole("heading", { name: "No record drift found" })).toBeVisible();
    await measure(managed);

    await page.goto("/domains/synthetic.invalid/lockdown", { waitUntil: "domcontentloaded" });
    const lockdown = page.locator('[data-screen="domain-lockdown"]');
    await expect(lockdown.getByText("No lockdown verification has completed yet.")).toBeVisible();
    await lockdown.getByRole("button", { name: "Verify lockdown now" }).click();
    await expect(lockdown.locator('[data-lockdown-status="locked"]')).toBeVisible();
    await measure(lockdown);
    expect(mutations).toEqual([
      "POST /api/v1/pending-changes/synthetic-change/approve",
      "POST /api/v1/managed-records/synthetic-record/restore",
      "POST /api/v1/lockdown/verify",
    ]);
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "All action responses were intercepted. No DNS publication, restore, approval or verification reached the backend. Lockdown offers verification, not publication.",
    });
  });
}

/** @param {import("@playwright/test").Locator} target */
async function measure(target) {
  const samples = await textContrast(target);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
}

/** @param {boolean} approved */
function pendingChange(approved) {
  return {
    id: "synthetic-change",
    recordName: "synthetic-record",
    recordType: "TXT",
    state: approved ? "applied" : "pending",
    currentValues: ["synthetic-current"],
    proposedValues: ["synthetic-previous"],
    evidence: {
      heuristic: "managed-record-drift",
      previousObservedAt: "2026-09-01T00:00:00Z",
      currentObservedAt: "2026-09-02T00:00:00Z",
    },
  };
}

function managedRecord() {
  return {
    recordKey: "synthetic-record",
    recordKind: "txt",
    recordName: "synthetic-record",
    recordType: "TXT",
    management: "managed",
    previous: {
      state: "present",
      values: ["synthetic-previous"],
      observedAt: "2026-09-01T00:00:00Z",
    },
    current: {
      state: "present",
      values: ["synthetic-current"],
      observedAt: "2026-09-02T00:00:00Z",
    },
    restore: { available: true, value: "synthetic-previous" },
  };
}

/** @param {boolean} verified */
function lockdownGuide(verified) {
  return {
    policyDomain: "synthetic.invalid",
    eligible: true,
    publicationMode: "instructions-only",
    records: [
      {
        kind: "mx-null",
        type: "MX",
        name: "synthetic.invalid",
        value: "0 .",
        instruction: "Review the generated value.",
      },
    ],
    rollback: ["Review the domain classification before restoring sending."],
    alerting: { ruleType: "lockdown-drift", enabledByDefault: false },
    verification: verified
      ? {
          status: "locked",
          checkedAt: "2026-09-07T12:00:00Z",
          observedMessageCount: 0,
          records: [{ kind: "mx-null", status: "matching", observed: ["0 ."] }],
        }
      : null,
  };
}
