import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const changeId = "01J00000000000000000000000";

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reviews exact drift evidence before explicitly approving a pending change", async ({
  page,
}) => {
  let state = "pending";
  await page.route("**/api/v1/pending-changes", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ status: "ok", data: { changes: [change(state)] } }),
    }),
  );
  await page.route(`**/api/v1/pending-changes/${changeId}/approve`, (route) => {
    state = "approved";
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ status: "ok", data: { change: change(state) } }),
    });
  });
  await page.goto("/pending-changes");
  const card = page.locator(`[data-pending-change="${changeId}"]`);
  await expect(card).toContainText("current-value");
  await expect(card).toContainText("known-good-value");
  await expect(card).toContainText("2026-08-23T00:00:00.000Z");
  await expect(card).toContainText("2026-08-24T00:00:00.000Z");
  await card.getByRole("button", { name: "Approve and apply", exact: true }).click();
  await expect(card).toContainText("approved");
});

/** @param {string} state */
function change(state) {
  return {
    id: changeId,
    state,
    recordName: "_dmarc.example.invalid",
    recordType: "TXT",
    currentValues: ["current-value"],
    proposedValues: ["known-good-value"],
    evidence: {
      heuristic: "managed-record-drift",
      previousObservedAt: "2026-08-23T00:00:00.000Z",
      currentObservedAt: "2026-08-24T00:00:00.000Z",
    },
  };
}
