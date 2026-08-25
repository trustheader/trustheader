import { expect, test } from "@playwright/test";
import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

test("an operator reviews a populated spoof incident and its unsent evidence artifacts", async ({
  page,
}) => {
  const requests = [];
  const responses = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path.startsWith("/api/v1/incidents")) requests.push(path);
  });
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (response.request().method() === "GET" && path.startsWith("/api/v1/incidents"))
      responses.push([path, response.status()]);
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Spoof incidents", exact: true }).click();
  await expect(page).toHaveURL(/\/incidents$/u);
  const screen = page.locator('[data-screen="incidents"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  const rows = screen.locator("[data-incident-row]");
  await expect(rows.first(), "deployed tenant has no populated spoof incident").toBeVisible({
    timeout: 30_000,
  });
  await rows.first().getByRole("button", { name: "Review incident", exact: true }).click();
  const detail = screen.locator("[data-incident-detail]");
  await expect(detail).toBeVisible();
  await expect(detail.getByText(/Verdict quality:/u)).toBeVisible();
  await expect(detail.getByText(/Report provenance:/u)).toBeVisible();
  await expect(detail.getByText(/Review only\./u)).toBeVisible();
  await expect(detail.getByText(/has not sent or submitted/u)).toBeVisible();
  await expect(screen.locator("[data-wave24-stub]")).toHaveCount(0);
  const incidentId = requests.find((path) => /^\/api\/v1\/incidents\/[^/]+$/u.test(path));
  expect(incidentId).toBeTruthy();
  expect(requests).toEqual([
    "/api/v1/incidents",
    incidentId,
    `${incidentId}/evidence`,
    `${incidentId}/takedown`,
  ]);
  await expect.poll(() => responses.length).toBe(4);
  expect(responses.toSorted(([left], [right]) => left.localeCompare(right))).toEqual(
    requests.map((path) => [path, 200]).toSorted(([left], [right]) => left.localeCompare(right)),
  );
});
