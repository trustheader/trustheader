import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { installInboundFixtures, quality } from "./wave50-inbound-fixtures.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

for (const theme of ["light", "dark"]) {
  test(`fixture-backed correspondent inventory and evidence in ${theme}`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
    const noWrites = await installInboundFixtures(
      page,
      quality(
        "unavailable",
        "receiving-route-unavailable",
        "Configure the tenant's trusted receiving route before scoring inbound mail.",
      ),
    );
    await page.goto("/inbound", { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const inventory = page.getByRole("region", { name: "Inbound correspondent inventory" });
    await expect(inventory).toBeVisible();
    for (const name of ["Observed volume", "First seen", "Last seen"])
      await expect(inventory.getByRole("columnheader", { name, exact: true })).toBeVisible();
    const row = inventory.locator('[data-correspondent="example.invalid"]');
    await expect(row).toContainText("First contact");
    await expect(row).toContainText("1 pass, 1 fail, 0 none, and 1 not assessable");
    await expect(page.locator('[data-inbound-summary="correspondents"]')).toContainText(
      "Retained copies5",
    );
    await row.getByRole("link", { name: "example.invalid", exact: true }).click();
    const detail = page.locator('[data-screen="inbound-correspondent"]');
    await expect(detail.locator('[data-first-contact-evidence="present"]')).toBeVisible();
    await expect(detail.getByText("First-contact evidence", { exact: true })).toBeVisible();
    const evidence = detail.getByRole("region", { name: "Scrollable header-derived evidence" });
    for (const name of [
      "Authentication-result entries",
      "ARC seals",
      "List-ID domains",
      "Posture treatment",
    ])
      await expect(evidence.getByRole("columnheader", { name, exact: true })).toBeVisible();
    await expect(
      evidence.getByText("Excluded from observed posture (forwarded copy)", { exact: true }),
    ).toBeVisible();
    await expect(
      evidence.getByText("Excluded from observed posture (list traffic)", { exact: true }),
    ).toBeVisible();
    noWrites();
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "Synthetic GET responses prove presentation; genuine traffic and persistence are separate evidence.",
    });
  });
}
