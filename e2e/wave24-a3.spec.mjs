import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @param {import('@playwright/test').Page} page */
function captureApiRequests(page) {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) requests.push(`${request.method()} ${url.pathname}`);
  });
  return requests;
}

test("an unknown bookmark remains visibly not found instead of rendering Overview", async ({
  page,
}) => {
  const apiRequests = captureApiRequests(page);

  await page.goto("/a-bookmark-with-a-typo");

  await expect(page).toHaveURL(/\/a-bookmark-with-a-typo$/u);
  const screen = page.locator('[data-screen="not-found"]');
  await expect(screen).toBeVisible();
  await expect(screen.getByRole("heading", { name: "Page not found", exact: true })).toBeVisible();
  await expect(
    screen.getByRole("link", { name: "Return to overview", exact: true }),
  ).toHaveAttribute("href", "/");
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(
    "Page not found",
  );
  await expect(page.locator('[data-screen="overview"]')).toHaveCount(0);
  expect(apiRequests).toEqual([]);
});

test("explicit themes survive refresh before first paint and system resumes OS following", async ({
  page,
}) => {
  const apiRequests = captureApiRequests(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addInitScript(() => {
    requestAnimationFrame(() => {
      /** @type {{ __themeAtFirstFrame?: string | null }} */ (globalThis).__themeAtFirstFrame =
        document.documentElement.getAttribute("data-theme");
    });
  });
  await page.goto("/not-found");
  await page.evaluate(() => localStorage.removeItem("trustheader-theme"));
  await page.reload();

  const selector = page.getByRole("combobox", { name: "Theme" });
  const app = page.locator(".app");
  await expect(selector).toHaveValue("system");
  await expect(app).toHaveAttribute("data-theme", "system");

  for (const theme of ["dark", "light"]) {
    await selector.selectOption(theme);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("trustheader-theme")))
      .toBe(theme);
    await page.reload();
    await expect(selector).toHaveValue(theme);
    await expect(app).toHaveAttribute("data-theme", theme);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            /** @type {{ __themeAtFirstFrame?: string | null }} */ (globalThis).__themeAtFirstFrame,
        ),
      )
      .toBe(theme);
  }

  await selector.selectOption("system");
  await page.reload();
  await expect(selector).toHaveValue("system");
  await expect(app).toHaveAttribute("data-theme", "system");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          /** @type {{ __themeAtFirstFrame?: string | null }} */ (globalThis).__themeAtFirstFrame,
      ),
    )
    .toBe("system");
  await expect
    .poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
    .toBe(true);
  expect(apiRequests).toEqual([]);
});
