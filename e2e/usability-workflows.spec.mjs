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

test("diagnostics separates payload totals, provenance and lifecycle annotations", async ({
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
    "Tenant-attributed received payloads (30d)",
    "Payloads with accepted report children",
    "Active unresolved payloads",
    "Accepted report children",
    "Resolved classification records",
  ];

  for (const metric of metrics) {
    const card = main.locator(".stat-card", { hasText: metric }).first();
    await expect(card, `${metric} is missing`).toBeVisible();
    const value = ((await card.textContent()) ?? "").replace(metric, "").trim();

    // A metric is acceptable when it is measured, or when it says why it is not.
    // A bare "Unknown" is neither.
    const measured = /\d/.test(value);
    const explained = /cannot be attributed|is unavailable/.test(value);
    expect(
      measured || explained,
      `${metric} reported "${value}" with no figure and no reason`,
    ).toBe(true);
  }

  // Guard the semantic split itself. A set of numeric cards can still pass
  // while lifecycle rows and provenance are silently collapsed into one total.
  const provenance = main.getByRole("heading", { name: "Active unresolved provenance" });
  const lifecycle = main.getByRole("heading", { name: "Lifecycle annotations" });
  await expect(provenance).toBeVisible();
  await expect(lifecycle).toBeVisible();
  await expect(
    main.getByText("Standards-shaped parser or routing gap", { exact: true }),
  ).toBeVisible();
  await expect(main.getByText("Unavailable", { exact: true })).toBeVisible();
  await expect(
    main.getByText("These annotations can overlap. They do not form a grand total.", {
      exact: true,
    }),
  ).toBeVisible();

  const retained = main.locator(
    'section[aria-labelledby="retained-payload-classification-heading"]',
  );
  await expect(
    retained.getByRole("heading", { name: "Retained payload classification", exact: true }),
  ).toBeVisible();
  await expect(
    retained.getByText(
      "Origin and authentication provenance are unavailable, so structure identifies a processing candidate, not a sender.",
      { exact: true },
    ),
  ).toBeVisible();
  for (const category of [
    "Standards-shaped, no stored child",
    "Accepted-child lifecycle history",
    "Explicit hardening rejection",
    "Attachment-free or non-report",
    "Opaque retry or unavailable",
  ]) {
    const card = retained.locator(".stat-card", { hasText: category });
    await expect(card, `${category} is missing`).toBeVisible();
    const value = ((await card.textContent()) ?? "").replace(category, "").trim();
    expect(value, `${category} has no measured count`).toMatch(/^\d+$/u);
  }
});

test("an explanation is reachable by keyboard on every view that carries one", async ({ page }) => {
  const surfaces = [
    { path: "/", screen: "overview" },
    { path: "/domains", screen: "domains" },
    { path: "/sources", screen: "sources" },
    { path: "/rollout", screen: "rollout" },
    { path: "/scheduled-exports", screen: "scheduled-exports" },
  ];
  let proven = 0;

  for (const surface of surfaces) {
    await page.goto(surface.path);

    // Wait for this route's named screen before selecting its explanation. The
    // application shell survives navigation, so a page-wide locator can bind
    // to a disclosure from the previous route while the new one mounts lazily.
    const screen = page.locator(`[data-screen="${surface.screen}"]`);
    await expect(screen, `${surface.path} did not mount its screen`).toBeVisible({
      timeout: 30_000,
    });
    const details = screen.locator("details.explanation").first();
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

test("point-of-use throughput explanations state the domain consequence", async ({ page }) => {
  await page.goto("/diagnostics");
  const screen = page.locator('[data-screen="diagnostics"]');
  await expect(screen.getByRole("heading", { name: "Diagnostics", exact: true })).toBeVisible({
    timeout: 30_000,
  });

  const population = screen.locator('[aria-label="Pipeline totals"] .stat-card');
  await expect(population.first()).toBeVisible();
  expect(await population.count()).toBeGreaterThan(0);

  const region = screen.locator('[data-point-of-use-explanation="pipeline-throughput-states"]');
  await expect(region).toBeVisible();
  const disclosure = region.locator("details#throughput-state-explanation");
  const summary = disclosure.locator("> summary");
  await expect(summary).toHaveAccessibleName("What each throughput state means");
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("open", /.*/);
  await expect(disclosure.locator(".explanation-content")).toContainText(
    "the pipeline lacks enough evidence to decide",
  );
  await expect(disclosure.locator(".explanation-content")).toContainText(
    "never treated as a healthy result",
  );
});

test("schedule actions belong to the selected schedule, not its downloads", async ({ page }) => {
  await page.goto("/scheduled-exports");

  // A route-only marker and non-empty schedule population prevent measuring the lazy loading shell.
  const screen = page.locator('[data-screen="scheduled-exports"]');
  const scheduleRows = screen.locator("[data-schedule-row]");
  await expect(scheduleRows.first()).toBeVisible({ timeout: 30_000 });
  expect(await scheduleRows.count(), "no schedules rendered").toBeGreaterThan(0);

  // The deployed data set has completed files; prove this is the real selected-schedule surface.
  const downloads = page.getByRole("region", { name: "Downloads", exact: true });
  await expect(downloads).toBeVisible({ timeout: 30_000 });
  const downloadRows = downloads.locator("[data-artifact-row]");
  await expect(downloadRows.first()).toBeVisible({ timeout: 30_000 });
  expect(await downloadRows.count(), "no downloads rendered").toBeGreaterThan(0);

  const selectedSchedule = page.getByRole("region", {
    name: "Selected schedule",
    exact: true,
  });
  await expect(selectedSchedule).toBeVisible();
  await expect(selectedSchedule).toHaveAccessibleName("Selected schedule");
  await expect(downloads).toHaveAccessibleName("Downloads");

  const resume = page.getByRole("button", { name: "Resume schedule", exact: true });
  const remove = page.getByRole("button", { name: "Remove schedule", exact: true });
  await expect(resume).toBeVisible();
  await expect(remove).toBeVisible();
  await expect(
    selectedSchedule.getByRole("button", { name: "Resume schedule", exact: true }),
  ).toHaveCount(1);
  await expect(
    selectedSchedule.getByRole("button", { name: "Remove schedule", exact: true }),
  ).toHaveCount(1);
  await expect(downloads.getByRole("button", { name: "Resume schedule", exact: true })).toHaveCount(
    0,
  );
  await expect(downloads.getByRole("button", { name: "Remove schedule", exact: true })).toHaveCount(
    0,
  );

  await expect(remove).toHaveAccessibleDescription(
    /Removing this schedule stops its future reports.*Already-generated download files will no longer be available from this schedule/i,
  );
  const consequencePrecedesAction = await selectedSchedule.evaluate((region) => {
    const consequence = region.querySelector("#remove-schedule-consequence");
    const action = region.querySelector('button[aria-describedby="remove-schedule-consequence"]');
    return Boolean(
      consequence &&
        action &&
        consequence.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
  expect(consequencePrecedesAction, "removal consequence does not precede the action").toBe(true);
});

test("sender inventory is the entry point and classification keeps its consequences and history", async ({
  page,
}) => {
  await page.goto("/sources");
  const screen = page.locator('[data-screen="sources"]');
  const inventory = screen.getByRole("region", { name: "Sender inventory", exact: true });
  await expect(inventory).toHaveAttribute("data-source-workflow", "inventory-first", {
    timeout: 30_000,
  });

  // Guard ordering/history assertions against loading or an empty inventory.
  const sourceRows = inventory.getByRole("listitem");
  await expect(sourceRows.first()).toBeVisible({ timeout: 30_000 });
  expect(await sourceRows.count(), "sender inventory was empty").toBeGreaterThan(0);

  const classification = screen.getByRole("region", {
    name: "Optional source classification",
    exact: true,
  });
  await expect(classification).toHaveAttribute("data-source-workflow", "classification-optional");
  const inventoryPrecedesClassification = await inventory.evaluate((element) => {
    const next = document.querySelector('[data-source-workflow="classification-optional"]');
    return (
      next !== null &&
      Boolean(element.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  });
  expect(inventoryPrecedesClassification).toBe(true);

  const explanation = classification.locator("details.explanation");
  const summary = explanation.getByText("What a source classification changes", { exact: true });
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(explanation).toHaveAttribute("open", /.*/);
  await expect(
    classification.getByText(/New-sender alerts stop treating it as unresolved/u),
  ).toBeVisible();
  await expect(classification.getByText(/do not change the domain posture score/u)).toBeVisible();
  await expect(classification.getByText(/does not delete observations/u)).toBeVisible();
  await expect(classification.getByText(/Unclassified is a supported state/u)).toBeVisible();

  const firstSource = sourceRows.first().getByRole("link");
  await expect(firstSource).toHaveAttribute("href", /^\/sources\/[^/]+$/u);
  await firstSource.click();
  const drilldown = page.locator('#source-drilldown [data-embedded-source="true"]');
  await expect(drilldown).toBeVisible({ timeout: 30_000 });
  await expect(
    drilldown.getByRole("heading", { name: "Operator decision", exact: true }),
  ).toBeVisible();
  await expect(
    drilldown.getByRole("heading", { name: "Decision history", exact: true }),
  ).toBeVisible();
  await expect(
    drilldown.getByRole("heading", { name: "Authentication history", exact: true }),
  ).toBeVisible();
});

const wave19Domain = process.env.WAVE19_DOMAIN;
const wave19State = process.env.WAVE19_DOMAIN_STATE;
const wave19StateNames = {
  healthy: "Healthy",
  stale: "Check is stale",
  "action-needed": "Records need action",
  "could-not-check": "Records could not be checked",
  unchecked: "Not yet checked",
};

test("domain health state is calm, bounded, named and actionable", async ({ page }) => {
  expect(
    wave19Domain,
    "set WAVE19_DOMAIN to an authorised domain driven into a named state",
  ).toBeTruthy();
  expect(wave19State, "set WAVE19_DOMAIN_STATE to the domain's expected state").toBeTruthy();
  expect(Object.hasOwn(wave19StateNames, wave19State), `unsupported state ${wave19State}`).toBe(
    true,
  );
  const stateName = wave19StateNames[wave19State];

  await page.goto("/domains");
  for (const width of [390, 1280, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.reload();

    const route = page.locator('[data-usability-marker="domain-health-fields-v1"]');
    await expect(route).toBeVisible({ timeout: 30_000 });
    const rows = route.locator(".domain-list-row");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), "domain population must be non-empty").toBeGreaterThan(0);

    const row = rows.filter({
      has: page.getByRole("button", { name: `Open ${wave19Domain}`, exact: true }),
    });
    await expect(row).toHaveCount(1);
    const health = row.getByRole("group", {
      name: `Domain health: ${stateName}`,
      exact: true,
    });
    await expect(health).toBeVisible();
    await expect(health).toHaveAttribute("data-domain-health-state", wave19State);
    const fields = health.locator("[data-domain-health-field]");
    expect(await fields.count(), "health field population must be non-empty").toBeGreaterThan(0);
    const stateField = health.locator('[data-domain-health-field="state"]');
    await expect(stateField).toHaveAccessibleName(`Health state: ${stateName}`);
    await expect(stateField).toContainText(stateName);
    expect(((await stateField.locator(".health-glyph").textContent()) ?? "").trim()).not.toBe("");
    const threshold = health.locator('[data-domain-health-field="threshold"]');
    await expect(threshold).toHaveAccessibleName("Staleness threshold: 36 hours");
    await expect(threshold).toContainText("Stale after 36 hours");
    await expect(health.locator('[data-domain-health-field="observation"]')).toHaveAccessibleName(
      /^Last DNS check: .+$/u,
    );

    const geometry = await row.evaluate((node) => {
      const rowBox = node.getBoundingClientRect();
      const mainBox = node.querySelector(".domain-list-row-main").getBoundingClientRect();
      const healthNode = node.querySelector(".domain-list-health");
      const healthBox = healthNode.getBoundingClientRect();
      const widths = [...healthNode.querySelectorAll("[data-domain-health-field]")].map(
        (field) => field.getBoundingClientRect().width,
      );
      const tracks = getComputedStyle(node)
        .gridTemplateColumns.split(/\s+/)
        .map((value) => Number.parseFloat(value));
      const overlaps = !(
        mainBox.right <= healthBox.left ||
        healthBox.right <= mainBox.left ||
        mainBox.bottom <= healthBox.top ||
        healthBox.bottom <= mainBox.top
      );
      return {
        row: { left: rowBox.left, right: rowBox.right },
        health: { left: healthBox.left, right: healthBox.right, width: healthBox.width },
        widths,
        tracks,
        overlaps,
      };
    });
    expect(geometry.health.width).toBeGreaterThan(0);
    expect(geometry.health.left).toBeGreaterThanOrEqual(geometry.row.left - 0.5);
    expect(geometry.health.right).toBeLessThanOrEqual(geometry.row.right + 0.5);
    expect(geometry.widths.length).toBeGreaterThan(0);
    expect(geometry.widths.every((value) => value > 0)).toBe(true);
    expect(geometry.tracks.length).toBeGreaterThan(0);
    expect(geometry.tracks.every((value) => Number.isFinite(value) && value > 0)).toBe(true);
    expect(geometry.overlaps).toBe(false);

    const verify = row.getByRole("button", {
      name: `Verify DNS for ${wave19Domain}: ${stateName}`,
      exact: true,
    });
    await expect(verify).toHaveCount(wave19State === "healthy" ? 0 : 1);
  }

  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => localStorage.setItem("trustheader-theme", value), theme);
    await page.reload();
    const themedRow = page.locator(".domain-list-row").filter({
      has: page.getByRole("button", { name: `Open ${wave19Domain}`, exact: true }),
    });
    await expect(themedRow).toHaveCount(1);
    const field = themedRow
      .getByRole("group", { name: `Domain health: ${stateName}`, exact: true })
      .locator('[data-domain-health-field="state"]');
    await expect(field).toBeVisible();
    const ratio = await field.evaluate((node) => {
      const luminance = (value) => {
        const numbers = value.match(/-?[\d.]+/g)?.map(Number) ?? [];
        if (value.startsWith("oklch(")) {
          const [L, C, hue = 0] = numbers;
          const radians = (hue * Math.PI) / 180;
          const a = C * Math.cos(radians);
          const b = C * Math.sin(radians);
          const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
          const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
          const s0 = L - 0.0894841775 * a - 1.291485548 * b;
          const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
          const rgb = [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
          ].map((channel) => Math.max(0, Math.min(1, channel)));
          return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
        }
        const rgb = value.startsWith("color(srgb")
          ? numbers.slice(0, 3)
          : numbers.slice(0, 3).map((number) => number / 255);
        const linear = rgb.map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        );
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
      };
      const style = getComputedStyle(node);
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
    expect(ratio, `${theme} state-field contrast`).toBeGreaterThanOrEqual(4.5);
  }

  await page.getByRole("button", { name: `Open ${wave19Domain}`, exact: true }).click();
  const forceCheck = page.getByRole("button", {
    name: `Force DNS check for ${wave19Domain}`,
    exact: true,
  });
  await expect(forceCheck).toBeVisible();
  const verification = page.locator(".domain-verification-pill");
  await expect(verification).toBeVisible();
  const previousVerificationName = await verification.getAttribute("aria-label");
  expect(previousVerificationName, "the existing verification must name its checked time").toMatch(
    /^Health: .+; checked .+$/u,
  );
  await page.waitForTimeout(1_100);
  const verificationResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/domains/${encodeURIComponent(wave19Domain)}/verify`) &&
      response.request().method() === "POST",
  );
  await forceCheck.click();
  expect((await verificationResponse).status()).toBe(200);
  await expect(verification).not.toHaveAttribute("aria-label", previousVerificationName);
  await page.getByRole("button", { name: "Refresh monitored domains", exact: true }).click();
  const refreshedRow = page.locator(".domain-list-row").filter({
    has: page.getByRole("button", { name: `Open ${wave19Domain}`, exact: true }),
  });
  await expect(
    refreshedRow.getByRole("group", { name: `Domain health: ${stateName}`, exact: true }),
  ).toBeVisible();
});
