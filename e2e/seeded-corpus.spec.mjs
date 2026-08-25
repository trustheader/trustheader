import { expect, test } from "@playwright/test";

import { navigateToAppReadyState } from "./app-ready.mjs";
import { seededCorpusMarkers } from "./seeded-corpus.manifest.mjs";

test("the Wave 25 local seed populates every declared consumer surface", async ({ page }) => {
  const response = await navigateToAppReadyState(page);
  expect(response).not.toBeNull();
  expect(response?.ok()).toBe(true);

  for (const entry of seededCorpusMarkers) {
    const result = await page.evaluate(async (path) => {
      const apiResponse = await fetch(path, { headers: { accept: "application/json" } });
      return { status: apiResponse.status, body: await apiResponse.text() };
    }, entry.path);

    expect(result.status, `${entry.consumers.join(", ")} failed at ${entry.path}`).toBe(200);
    for (const marker of entry.markers) {
      expect(
        result.body,
        `${entry.consumers.join(", ")} did not expose ${marker} at ${entry.path}`,
      ).toContain(marker);
    }
  }
});
