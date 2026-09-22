import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator sees the privacy disclosure and sends exactly once on explicit analysis", async ({
  page,
}) => {
  /** @type {import('@playwright/test').Request[]} */
  const requests = [];
  let submittedBytes = 0;
  await page.route("**/api/v1/spam-check", async (route) => {
    requests.push(route.request());
    submittedBytes = route.request().postDataBuffer()?.byteLength ?? 0;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        apiVersion: "v1",
        status: "ok",
        data: {
          score: 2.4,
          rules: [
            {
              name: "BAYES_90",
              score: 2.4,
              description: "Message has a high probability of being spam",
            },
          ],
          report: "Long-form SpamAssassin report for the uploaded message.",
        },
      }),
    });
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Spam check", exact: true }).click();
  await expect(page).toHaveURL(/\/spam-check$/u);

  const screen = page.getByRole("region", { name: "Spam check", exact: true });
  await expect(screen.getByRole("heading", { name: "Spam check", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    screen.getByText(/sent to Postmark's SpamCheck API for this request/u, { exact: false }),
  ).toBeVisible();
  await expect(
    screen.getByText(
      /retains neither the message nor the SpamCheck result beyond this browser session/u,
      {
        exact: false,
      },
    ),
  ).toBeVisible();
  expect(requests).toHaveLength(0);

  await screen.locator("input[type=file]").setInputFiles({
    name: "message.eml",
    mimeType: "message/rfc822",
    buffer: Buffer.from(
      "From: sender@example.invalid\r\nTo: recipient@example.invalid\r\n\r\nHello",
    ),
  });
  expect(requests).toHaveLength(0);

  await screen.getByRole("button", { name: "Analyze message", exact: true }).click();
  await expect(
    screen.getByRole("heading", { name: "SpamAssassin result", exact: true }),
  ).toBeVisible();
  await expect(screen.getByTestId("spam-check-score")).toHaveText("2.4");
  await expect(screen.getByText("BAYES_90", { exact: true })).toBeVisible();
  await expect(
    screen.getByText("Long-form SpamAssassin report for the uploaded message.", { exact: true }),
  ).toBeVisible();
  await expect.poll(() => requests.length).toBe(1);
  const [request] = requests;
  if (request === undefined) throw new Error("The spam-check request was not observed.");
  expect(request.method()).toBe("POST");
  expect(submittedBytes).toBeGreaterThan(0);
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
});
