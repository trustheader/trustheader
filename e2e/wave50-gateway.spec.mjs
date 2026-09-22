import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";
import { installInboundFixtures, quality } from "./wave50-inbound-fixtures.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });
const states = [
  quality(
    "not-assessable",
    "gateway-in-path",
    "Point the monitored domain's MX at the mailbox provider or configure the approved gateway to preserve original evaluation.",
  ),
  quality(
    "assessable",
    null,
    "The receiving path preserves an evaluable original authentication result.",
  ),
  quality(
    "unavailable",
    "receiving-route-unavailable",
    "Configure the tenant's trusted receiving route before scoring inbound mail.",
  ),
];
for (const state of states) {
  test(`fixture-backed receiving-path guidance: ${state.reason ?? "direct"}`, async ({ page }) => {
    const noWrites = await installInboundFixtures(page, state);
    await page.goto("/inbound", { waitUntil: "domcontentloaded" });
    const banner = page.locator("[data-inbound-verdict-quality]");
    await expect(banner).toHaveAttribute("data-inbound-verdict-quality", state.qualityState);
    await expect(banner).toContainText(state.remediation);
    if (state.qualityState === "assessable")
      await expect(banner).not.toContainText("excluded from scores and rates");
    else await expect(banner).toContainText("excluded from scores and rates");
    if (state.reason === "receiving-route-unavailable")
      await expect(banner).not.toContainText("Retry DNS");
    noWrites();
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "Synthetic trusted-state response, not an observation of a genuine receiving gateway.",
    });
  });
}
