import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator filters the append-only audit trail", async ({ page }) => {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/audit") {
      requests.push(url.search);
    }
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Audit log", exact: true }).click();
  await expect(page).toHaveURL(/\/audit$/u);
  const screen = page.getByRole("region", { name: "Audit log", exact: true });
  const rows = screen.locator("tbody tr");
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const actor = (await rows.first().locator("td").nth(1).textContent())?.trim() ?? "";
  expect(actor).not.toBe("");

  await screen.getByLabel("Actor identity key", { exact: true }).fill(actor);
  const filteredResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.pathname === "/api/v1/audit" &&
      url.searchParams.get("actor") === actor
    );
  });
  await screen.getByRole("button", { name: "Apply filters", exact: true }).click();
  expect((await filteredResponse).ok()).toBe(true);
  await expect.poll(() => requests).toHaveLength(2);
  await expect(rows.first()).toBeVisible();
  const actors = await rows.locator("td:nth-child(2)").allTextContents();
  expect(actors.length).toBeGreaterThan(0);
  expect(actors.every((value) => value.trim() === actor)).toBe(true);
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
});
