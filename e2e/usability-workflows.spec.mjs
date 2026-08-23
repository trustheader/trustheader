import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/**
 * These cover the workflows a person could not complete before Wave 17. Each one
 * drives the deployed application the way an operator does, because every defect
 * they cover passed the unit suite while the product was unusable.
 */

test("an operator reaches real report results by choosing a monitored domain", async ({ page }) => {
  // Start where a person starts, so a dead end anywhere on the route fails here.
  await page.goto("/");
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page).toHaveURL(/\/reports/);

  const picker = page.getByRole("region", { name: /Choose a policy domain for Reports/i });
  await expect(picker).toBeVisible();

  const choices = picker.getByRole("link");
  await expect(choices.first()).toBeVisible();
  const chosen = ((await choices.first().textContent()) ?? "").trim();
  expect(chosen.length).toBeGreaterThan(0);

  await choices.first().click();

  // The choice must survive in the URL so the view is linkable and reloadable.
  await expect(page).toHaveURL(/[?&]policyDomain=/);
  await expect(picker.locator('a[aria-current="page"]')).toHaveText(chosen);

  // Assert on the report surface itself. A non-empty main would still pass on
  // the dead end this test exists to catch, because the picker is in main too.
  await expect(page.locator('[aria-label="Report views"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[aria-label="Scrollable report table"]')).toBeVisible({
    timeout: 30_000,
  });

  await page.reload();
  await expect(picker.locator('a[aria-current="page"]')).toHaveText(chosen);
});

test("an operator reaches real assessment results by choosing a monitored domain", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Assessments", exact: true }).click();
  await expect(page).toHaveURL(/\/assessments/);

  const picker = page.getByRole("region", { name: /Choose a policy domain for Assessments/i });
  await expect(picker).toBeVisible();

  const choices = picker.getByRole("link");
  const chosen = ((await choices.first().textContent()) ?? "").trim();
  await choices.first().click();

  await expect(page).toHaveURL(/[?&]policyDomain=/);
  await expect(picker.locator('a[aria-current="page"]')).toHaveText(chosen);

  // The scored assessment is the result the operator came for.
  await expect(page.locator('[aria-label="Assessment score"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: chosen, exact: true })).toBeVisible();
});

test("the header no longer offers a search control that does nothing", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: /search/i })).toHaveCount(0);
  await expect(page.getByPlaceholder(/search/i)).toHaveCount(0);

  // The shortcut must be unregistered too, or it silently swallows the chord.
  const before = page.url();
  await page.keyboard.press("ControlOrMeta+k");
  await page.waitForTimeout(500);
  expect(page.url()).toBe(before);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("diagnostics renders measured values rather than Unknown for every metric", async ({
  page,
}) => {
  await page.goto("/diagnostics");
  const main = page.locator("main");

  // Wait for a measured figure rather than for the loading state to clear: the
  // loading state carries its text in its accessible name, so a textContent
  // check passes while the surface is still empty.
  await expect(main.getByText(/^\d+$/).first()).toBeVisible({ timeout: 30_000 });

  // Judge each headline metric on its own. An aggregate text check passes when
  // a single figure is real and every other one is a bare Unknown, which is the
  // page the stub produced.
  const metrics = [
    "Reports received (30d)",
    "Parsed reports",
    "Deduped",
    "Failed",
    "Unknown format",
  ];

  for (const metric of metrics) {
    const card = main.locator(".stat-card", { hasText: metric }).first();
    await expect(card, `${metric} is missing`).toBeVisible();
    const value = ((await card.textContent()) ?? "").replace(metric, "").trim();

    // A metric is acceptable when it is measured, or when it says why it is not.
    // A bare "Unknown" is neither.
    const measured = /\d/.test(value);
    const explained =
      /are not retained|cannot be attributed|is unavailable|do not classify|different cardinalities/.test(
        value,
      );
    expect(
      measured || explained,
      `${metric} reported "${value}" with no figure and no reason`,
    ).toBe(true);
  }
});

test("an explanation is reachable by keyboard on every view that carries one", async ({ page }) => {
  const surfaces = ["/", "/domains", "/sources", "/rollout", "/scheduled-exports"];
  let proven = 0;

  for (const surface of surfaces) {
    await page.goto(surface);

    // Routes mount lazily, so counting immediately after navigation reports an
    // absence that is really a race.
    const details = page.locator("details.explanation").first();
    await expect(details).toBeVisible({ timeout: 30_000 });
    const summary = details.locator("> summary");
    await expect(details).not.toHaveAttribute("open", /.*/);

    // Keyboard, not hover: an operator using a keyboard or a screen reader must
    // be able to reach the explanation at the point of use.
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(details).toHaveAttribute("open", /.*/);
    const revealed = (await details.locator(".explanation-content").textContent()) ?? "";
    expect(revealed.trim().length).toBeGreaterThan(0);
    proven += 1;
  }

  expect(proven).toBeGreaterThan(0);
});

test("no rendered text collides with other text on the monitored domains list", async ({
  page,
}) => {
  for (const width of [1280, 1440, 1920]) {
    // Size the viewport before loading: this layout is measured at paint time,
    // and resizing afterwards can report a stale, empty panel.
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/domains");

    // Guard against a vacuous pass: nothing overlaps on a panel with no rows.
    const panel = page.locator(".domain-list-panel");
    await expect(panel).toBeVisible({ timeout: 30_000 });
    const rows = panel.locator(".domain-list-row");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count()).toBeGreaterThan(0);
    const painted = await panel.evaluate(
      /** @param {Element} node */
      (node) =>
        [...node.querySelectorAll("*")].filter(
          (element) => element.children.length === 0 && (element.textContent ?? "").trim(),
        ).length,
    );
    expect(painted, `no domain rows rendered at ${width}px`).toBeGreaterThan(10);

    const collisions = await page.evaluate(() => {
      // Skip anything the browser is not painting, including the collapsed
      // content of a <details>, which still reports a layout box.
      /** @param {Element} element */
      const isHidden = (element) => {
        /** @type {Element | null} */
        let node = element;
        while (node) {
          if (node.nodeType === 1) {
            const style = getComputedStyle(node);
            if (
              style.contentVisibility === "hidden" ||
              style.visibility === "hidden" ||
              style.display === "none"
            ) {
              return true;
            }
            if (node.tagName === "DETAILS" && !node.hasAttribute("open")) {
              if (!node.querySelector("summary")?.contains(element)) return true;
            }
          }
          node = node.parentElement;
        }
        return false;
      };

      const boxes = [...document.querySelectorAll(".domain-list-panel *")]
        .filter((e) => e.children.length === 0 && (e.textContent ?? "").trim() && !isHidden(e))
        .map((e) => ({
          text: (e.textContent ?? "").trim().slice(0, 40),
          rect: e.getBoundingClientRect(),
        }))
        .filter((o) => o.rect.width > 0 && o.rect.height > 0);

      /** @type {string[]} */
      const found = [];
      for (const [index, first] of boxes.entries()) {
        for (const second of boxes.slice(index + 1)) {
          const a = first.rect;
          const b = second.rect;
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 4 && overlapY > 4) {
            found.push(`"${first.text}" overlaps "${second.text}"`);
          }
        }
      }
      return found;
    });

    expect(collisions, `overlapping text at ${width}px`).toEqual([]);
  }
});

test("scheduled export rows present each field distinctly and announce it clearly", async ({
  page,
}) => {
  for (const width of [1280, 1440, 1920]) {
    // Size the viewport before loading. Measuring after a resize can report the
    // layout the previous width produced.
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/scheduled-exports");

    // Guard against a vacuous pass: an empty page has no fields to concatenate.
    await expect(page.locator("[data-field]").first()).toBeVisible({ timeout: 30_000 });

    const fields = await page.evaluate(() =>
      [...document.querySelectorAll("[data-field]")].map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          field: element.getAttribute("data-field"),
          x: rect.x,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
        };
      }),
    );

    expect(fields.length, `no scheduled-export fields rendered at ${width}px`).toBeGreaterThan(4);

    // Every field must occupy its own box. Concatenation shows up as a zero
    // width or as two fields sharing the same horizontal space on one line.
    for (const field of fields) {
      expect(field.width, `${field.field} has no width at ${width}px`).toBeGreaterThan(0);
    }

    const collisions = [];
    for (const [index, first] of fields.entries()) {
      for (const second of fields.slice(index + 1)) {
        const overlapX = Math.min(first.right, second.right) - Math.max(first.x, second.x);
        const overlapY = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top);
        if (overlapX > 4 && overlapY > 4) {
          collisions.push(`${first.field} overlaps ${second.field}`);
        }
      }
    }
    expect(collisions, `overlapping scheduled-export fields at ${width}px`).toEqual([]);
  }

  // A field separated only by layout is still one run of text to a screen
  // reader, so each control has to carry a name that separates them. Do not
  // test for a comma anywhere in the name: the formatted timestamp contains
  // one of its own, which makes that check pass on a fully concatenated name.
  const downloads = await page.evaluate(() =>
    [...document.querySelectorAll("main a[download]")].map((element) => ({
      filename: element.getAttribute("download") ?? "",
      name: element.getAttribute("aria-label") ?? (element.textContent ?? "").trim(),
    })),
  );
  expect(downloads.length, "no download links rendered").toBeGreaterThan(0);
  for (const { filename, name } of downloads) {
    const segments = name.split(",").map((segment) => segment.trim());
    expect(
      segments.some((segment) => segment.endsWith(filename)),
      `"${name}" does not announce ${filename} as a field of its own`,
    ).toBe(true);

    // Every other field must be its own segment too, or the name is only
    // partly separated.
    expect(
      segments.length,
      `"${name}" does not separate filename, format, size and timestamp`,
    ).toBeGreaterThanOrEqual(4);
  }
});
