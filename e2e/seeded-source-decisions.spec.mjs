import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

// This spec changes stored decisions, so it belongs to the local seeded run only.
const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

const sources = ["Fictional benign forwarder", "Fictional spoofing cluster"];
const waitingAddress = "192.0.2.1";

test("a bulk decision is named, counted, stored and still there after a reload", async ({
  page,
}) => {
  const before = await readEntities(page);
  const changed = before.filter(({ name }) => sources.includes(name));
  expect(changed).toHaveLength(sources.length);
  try {
    await page.goto("/sources");
    for (const name of sources) {
      await page.getByRole("checkbox", { name: `Select source ${name}`, exact: true }).click();
    }
    await page.getByRole("button", { name: "Mark selected unauthorized", exact: true }).click();
    const dialog = page.getByRole("alertdialog", {
      name: "Mark 2 named sources as Unauthorized?",
      exact: true,
    });
    for (const name of sources) await expect(dialog.getByRole("list")).toContainText(name);
    expect(await readEntities(page)).toEqual(before);

    await dialog.getByRole("button", { name: "Mark 2 as Unauthorized", exact: true }).click();
    await expect(
      page.getByRole("main").getByText("2 named sources marked as Unauthorized.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]'),
    ).toHaveText("2 named sources marked as Unauthorized.");

    await page.reload();
    for (const { name, decision } of before) {
      await expect(page.getByLabel(`Decision for ${name}`, { exact: true })).toHaveValue(
        sources.includes(name) ? "unauthorized" : decision,
      );
    }
  } finally {
    for (const { key, decision } of changed) {
      await patch(page, `/api/v1/source-entities/${encodeURIComponent(key)}`, { decision });
    }
  }
});

test("a decided address leaves the onboarding queue and can be found as resolved", async ({
  page,
}) => {
  try {
    await page.goto("/sources?view=onboarding");
    const sender = page.getByRole("article", { name: `Sender ${waitingAddress}`, exact: true });
    await sender.getByRole("button", { name: "Mark authorized", exact: true }).click();
    await expect(
      page.getByRole("main").getByText(`${waitingAddress} marked as Authorized.`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]'),
    ).toHaveText(`${waitingAddress} marked as Authorized.`);
    await expect(sender).toHaveCount(0);

    await page.reload();
    await page.getByRole("button", { name: "Show resolved addresses", exact: true }).click();
    await expect(sender).toContainText("Resolved: Authorized");
  } finally {
    await patch(page, `/api/v1/sources/${waitingAddress}`, { decision: "uncategorized" });
  }
});

/**
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<{ key: string; name: string; decision: string }[]>}
 */
async function readEntities(page) {
  const response = await page.request.get("/api/v1/source-entities", { headers: accessHeaders });
  expect(response.ok()).toBe(true);
  /** @type {{ data: { entities: { key: string; name: string; decision: string }[] } }} */
  const body = await response.json();
  return body.data.entities.map(({ key, name, decision }) => ({ key, name, decision }));
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} path
 * @param {{ decision: string }} data
 */
async function patch(page, path, data) {
  const response = await page.request.patch(path, { headers: accessHeaders, data });
  expect(response.ok()).toBe(true);
}
