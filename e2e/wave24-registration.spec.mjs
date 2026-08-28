import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees the registration portfolio and its observed-mail signal", async ({
  page,
}) => {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/registration")
      requests.push(url.pathname);
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Registrations", exact: true }).click();
  await expect(page).toHaveURL(/\/registration$/u);
  const screen = page.getByRole("region", { name: "Registrations", exact: true });
  await expect(screen.getByRole("heading", { name: "Registrations", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect.poll(() => requests).toEqual(["/api/v1/registration"]);
  const portfolio = screen.getByRole("list", { name: "Registration portfolio", exact: true });
  const firstRegistration = portfolio.getByRole("listitem").first();
  await expect(firstRegistration).toBeVisible();
  await expect(firstRegistration).toContainText(
    /(?:No observed mail volume\.|Observed mail volume is available\.)/u,
  );
  const nonSendingDomain = portfolio
    .getByRole("listitem")
    .filter({ hasText: "archive.example.invalid" });
  if ((await nonSendingDomain.count()) === 1) {
    await expect(
      nonSendingDomain.getByText("No observed mail volume.", { exact: true }),
    ).toBeVisible();
    await expect(nonSendingDomain).toContainText("2031-01-01");
    await expect(nonSendingDomain).toContainText("clientTransferProhibited");
    await expect(nonSendingDomain).toContainText("ns1.example.invalid");
    await expect(nonSendingDomain).toContainText("No DS observed");
  }
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
});
