import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("inbound evidence surfaces distinguish recorded extraction loss from an unavailable observation", async ({
  page,
}) => {
  await installSyntheticInboundResponses(page);

  for (const path of [
    "/inbound",
    "/inbound/correspondents/synthetic.invalid",
    "/inbound/signals",
  ]) {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const note = page.locator("details").filter({ hasText: "Coverage and evidence limits" });
    await expect(note.locator('[data-inbound-extraction-loss="partial"]')).toBeAttached();
    await expect(note).not.toHaveAttribute("open", "");
    await note.locator("summary").click();
    const observation = page.getByRole("region", { name: "Inbound extraction-loss observation" });
    await expect(observation).toHaveAttribute("data-inbound-extraction-loss", "partial");
    await expect(observation).toHaveAttribute("data-inbound-extraction-recorded-count", "3");
    await expect(observation).toContainText("recorded at least 3 extraction-stage rejections");
    await expect(observation).toContainText("cannot calculate an extraction-rejection share");
    await expect(observation).not.toContainText("0 rejections");
  }

  await page.goto("/inbound/setup", { waitUntil: "domcontentloaded" });
  const setupNote = page.locator("details").filter({ hasText: "Coverage and evidence limits" });
  await expect(setupNote.locator('[data-inbound-extraction-loss="unavailable"]')).toBeAttached();
  await expect(setupNote).not.toHaveAttribute("open", "");
  await setupNote.locator("summary").click();
  const unavailable = page.getByRole("region", { name: "Inbound extraction-loss observation" });
  await expect(unavailable).toHaveAttribute("data-inbound-extraction-loss", "unavailable");
  await expect(unavailable).toContainText("does not show zero rejections");
  await expect(unavailable).not.toHaveAttribute("data-inbound-extraction-recorded-count");
  test.info().annotations.push({
    type: "renderer-only",
    description:
      "Synthetic count-only GET responses prove disclosure rendering; no capture, persistence or live correspondence is read.",
  });
});

/** @param {import("@playwright/test").Page} page */
async function installSyntheticInboundResponses(page) {
  await page.route("**/api/v1/inbound/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const data =
      pathname === "/api/v1/inbound/correspondents"
        ? { correspondents: [correspondent()], quality: quality(), extractionLoss: partial() }
        : pathname === "/api/v1/inbound/correspondents/synthetic.invalid"
          ? { correspondent: correspondent(), quality: quality(), extractionLoss: partial() }
          : pathname === "/api/v1/inbound/signals"
            ? { signals: [signal()], quality: quality(), extractionLoss: partial() }
            : pathname === "/api/v1/inbound/setup"
              ? {
                  enabled: false,
                  privacy: "metadata-only-bodies-discarded-before-any-write",
                  channels: [],
                  receivingRoutes: [],
                  extractionLoss: unavailable(),
                }
              : null;
    if (data === null) return route.fallback();
    await route.fulfill({ status: 200, json: { apiVersion: "v1", status: "ok", data } });
  });
}

function partial() {
  return {
    window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
    observationState: "partial",
    recordedRejections: 3,
    byReason: [{ reason: "inbound-non-message-part-too-large", count: 3 }],
    rejectionShare: null,
  };
}

function unavailable() {
  return {
    window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
    observationState: "unavailable",
    recordedRejections: null,
    byReason: [],
    rejectionShare: null,
  };
}

function quality() {
  return {
    status: "not-assessable",
    qualityState: "not-assessable",
    exclusion: { fromScores: true, fromRates: true, visible: true },
  };
}

function correspondent() {
  return {
    domain: "synthetic.invalid",
    firstSeenAt: "2026-08-02T00:00:00.000Z",
    lastSeenAt: "2026-08-02T00:01:00.000Z",
    volume: 1,
    verdictMix: { pass: 0, fail: 0, none: 1, notAssessable: 0 },
    forwardedVolume: 0,
    listVolume: 0,
    firstContact: true,
    arcEvidence: [],
  };
}

function signal() {
  return {
    id: "synthetic:not-assessable",
    kind: "not-assessable",
    subjectCorrespondentDomain: "synthetic.invalid",
    observedAt: "2026-08-02T00:01:00.000Z",
  };
}
