import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`source decision save renders its intercepted outcome in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const { mutations, entity } = await installSourceFixtures(page);

    await page.goto("/sources", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="sources"][data-source-model="named-entities"]');
    await expect(screen).toBeVisible();
    const row = screen.getByRole("row", { name: /Synthetic sender/u });
    const decision = row.getByRole("combobox", {
      name: `Decision for ${entity.name}`,
      exact: true,
    });
    await decision.selectOption("authorized");

    await expect(decision).toHaveValue("authorized");
    await expect(screen.getByText("Source decision stored.", { exact: true })).toBeVisible();
    await expect(
      page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]'),
    ).toHaveText("Source decision stored.");
    expect(mutations).toEqual(["PATCH /api/v1/source-entities/synthetic-source"]);
    expect(entity.decision).toBe("authorized");
    await assertContrast(screen);
    test.info().annotations.push({
      type: "renderer-only",
      description: "The source PATCH was intercepted locally; backend persistence was not proven.",
    });
  });
}

for (const theme of themes) {
  test(`incident status update renders its intercepted outcome in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const { mutations, incident } = await installIncidentFixtures(page);

    await page.goto("/incidents", { waitUntil: "domcontentloaded" });
    const screen = page.locator('[data-screen="incidents"]');
    await expect(screen).toBeVisible();
    await screen
      .getByRole("button", {
        name: "Open incident for 192.0.2.57",
        exact: true,
      })
      .click();
    const detail = screen.locator("[data-incident-detail]");
    await expect(detail).toBeVisible();

    await detail.getByRole("combobox", { name: "Status", exact: true }).selectOption("resolved");
    await detail
      .getByRole("textbox", { name: "Note", exact: true })
      .fill("Synthetic resolution note.");
    await detail.getByRole("button", { name: "Save incident update", exact: true }).click();

    await expect(screen.getByRole("status")).toContainText("Incident update saved.");
    await expect(detail).toContainText("Status: resolved");
    expect(mutations.filter((item) => item.startsWith("PATCH "))).toEqual([
      "PATCH /api/v1/incidents/synthetic-incident",
    ]);
    expect(incident.status).toBe("resolved");
    await assertContrast(detail);
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "The incident PATCH and refresh reads were intercepted locally; persistence was not proven.",
    });
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/** @param {import("@playwright/test").Page} page */
async function installSourceFixtures(page) {
  /** @type {string[]} */
  const mutations = [];
  const entity = sourceEntityFixture();
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${path}`);
      if (request.method() === "PATCH" && path === "/api/v1/source-entities/synthetic-source") {
        entity.decision = request.postDataJSON().decision;
        await fulfill(route, { entity });
        return;
      }
      throw new Error(`Unexpected source mutation: ${request.method()} ${path}`);
    }
    if (path === "/api/v1/source-entities") {
      await fulfill(route, { entities: [entity] });
      return;
    }
    await route.continue();
  });
  return { mutations, entity };
}

/** @param {import("@playwright/test").Page} page */
async function installIncidentFixtures(page) {
  /** @type {string[]} */
  const mutations = [];
  const incident = incidentFixture();
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${path}`);
      if (request.method() === "PATCH" && path === "/api/v1/incidents/synthetic-incident") {
        const patch = request.postDataJSON();
        incident.status = patch.status;
        incident.timeline = [
          ...incident.timeline,
          {
            eventId: "synthetic-event-2",
            occurredAt: "2026-09-07T13:00:00.000Z",
            detail: patch.note,
          },
        ];
        await fulfill(route, { incident });
        return;
      }
      throw new Error(`Unexpected incident mutation: ${request.method()} ${path}`);
    }
    if (path === "/api/v1/incidents") {
      await fulfill(route, { incidents: [incident], truncated: false });
      return;
    }
    if (path === "/api/v1/incidents/synthetic-incident") {
      await fulfill(route, { incident });
      return;
    }
    if (path === "/api/v1/incidents/synthetic-incident/evidence") {
      await fulfill(route, { pack: evidencePackFixture() });
      return;
    }
    if (path === "/api/v1/incidents/synthetic-incident/takedown") {
      await fulfill(route, { letter: takedownLetterFixture() });
      return;
    }
    await route.continue();
  });
  return { mutations, incident };
}

/** @param {import("@playwright/test").Route} route @param {object} data */
async function fulfill(route, data) {
  await route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
  });
}

/** @param {import("@playwright/test").Locator} locator */
async function assertContrast(locator) {
  const samples = await textContrast(locator);
  expect(samples.length, "Action state must contain measurable text.").toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, `${sample.tag} must meet AA.`).toBeGreaterThanOrEqual(4.5);
}

function sourceEntityFixture() {
  return {
    key: "synthetic-source",
    name: "Synthetic sender",
    attribution: "named",
    decision: "uncategorized",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 12,
    compliancePercent: 100,
    showAddressesByDefault: true,
    authenticityOrigins: {
      authenticallyIncluded: 12,
      operatorIncluded: 0,
      unassessed: 0,
    },
    addresses: [
      {
        ip: "192.0.2.57",
        ptr: null,
        asn: null,
        networkOperator: null,
        messageCount: 12,
        passingMessages: 12,
        lastSeen: "2026-09-07T12:00:00.000Z",
        authenticityOrigins: {
          authenticallyIncluded: 12,
          operatorIncluded: 0,
          unassessed: 0,
        },
      },
    ],
  };
}

function incidentFixture() {
  return {
    incidentId: "synthetic-incident",
    sourceIp: "192.0.2.57",
    sourceNetwork: "192.0.2.0/24",
    status: "investigating",
    openedAt: "2026-09-07T10:00:00.000Z",
    lastObservedAt: "2026-09-07T12:00:00.000Z",
    totalVolume: 4,
    observationCount: 1,
    evidence: [],
    timeline: [
      {
        eventId: "synthetic-event-1",
        occurredAt: "2026-09-07T12:00:00.000Z",
        detail: "Synthetic incident opened.",
      },
    ],
  };
}

function evidencePackFixture() {
  return {
    kind: "spoof-abuse-evidence-pack",
    totalVolume: 4,
    observedSources: ["192.0.2.57"],
    verdicts: [{ verdict: "spoof", quality: "high" }],
    provenance: [{ reportId: "synthetic-report", messageCount: 4 }],
    privacy: "Synthetic evidence only.",
  };
}

function takedownLetterFixture() {
  return {
    kind: "spoof-takedown-letter",
    reviewOnly: true,
    sent: false,
    abuseContact: null,
    body: "Synthetic review-only letter.",
  };
}
