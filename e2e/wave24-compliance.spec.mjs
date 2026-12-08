import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator exports a timestamped evidence pack with honest control mappings", async ({
  page,
}) => {
  /** @type {string[]} */
  const requests = [];
  /** @type {number[]} */
  const responses = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/compliance-evidence") {
      requests.push(url.searchParams.get("at") ?? "missing");
    }
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === "/api/v1/compliance-evidence") {
      responses.push(response.status());
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Compliance evidence", exact: true }).click();
  await expect(page).toHaveURL(/\/compliance$/u);

  const screen = page.locator('[data-screen="compliance-evidence"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => requests.length).toBe(1);
  await expect.poll(() => responses).toEqual([200]);
  expect(requests[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);

  await expect(
    screen.getByRole("table", {
      name: "Named control mappings and current evidence",
    }),
  ).toBeVisible();
  await expect(screen.getByText("PCI DSS v4.0.1", { exact: false }).first()).toBeVisible();
  await expect(screen.getByText("Supported, not mandated", { exact: true }).first()).toBeVisible();
  await expect(screen.getByText("Not assessable", { exact: true }).first()).toBeVisible();
  const mapping = screen.getByLabel("Control mapping", { exact: true });
  const senders = /** @type {const} */ ([
    ["google-bulk-sender-auth", "Google email sender guidelines"],
    ["yahoo-bulk-sender-auth", "Yahoo Sender Requirements & Recommendations"],
    ["microsoft-bulk-sender-auth", "Outlook high-volume sender requirements"],
  ]);
  for (const [id, framework] of senders) {
    await mapping.selectOption(id);
    await expect(screen.getByRole("heading", { name: new RegExp(framework, "u") })).toBeVisible();
    await expect(screen.getByText("Not assessable", { exact: true }).first()).toBeVisible();
  }
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download evidence pack", exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/compliance-evidence-.*\.json/u);
  expect(requests).toHaveLength(1);
});
