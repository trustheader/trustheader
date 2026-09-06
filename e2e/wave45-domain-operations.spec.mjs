import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedV2 = readExpectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Domain operation views retain actual GET state in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          /** @param {string} value */
          writeText(value) {
            if (sessionStorage.getItem("wave45-copy-failure") === "1") {
              return Promise.reject(new Error("Synthetic clipboard denial"));
            }
            sessionStorage.setItem("wave45-copied-value", String(value));
            return Promise.resolve();
          },
        },
      });
    });

    const domains = await monitoredDomains(page);
    const ordinaryDomain = domains[0]?.domain;
    if (ordinaryDomain === undefined)
      throw new Error("A populated monitored-domain list is required.");
    const lockdownDomain =
      domains.find((domain) => domain.intentionallyNonSending === true)?.domain ?? ordinaryDomain;

    /** @type {string[]} */
    const mutations = [];
    await page.route("**/api/v1/**", async (route) => {
      if (route.request().method() !== "GET") {
        mutations.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
        await route.abort();
        return;
      }
      await route.continue();
    });

    let focusChecks = await verifyJourney(page, ordinaryDomain);
    focusChecks += await verifySpfActivity(page, ordinaryDomain);
    focusChecks += await verifyLockdown(page, lockdownDomain);
    focusChecks += await verifyManagedRecords(page, ordinaryDomain);
    const exitDomain = await firstDomainWithExitBundle(page, domains);
    focusChecks += await verifyDelegationExit(page, exitDomain);

    expect(mutations, "Presentation proof must not verify, restore, publish, or mutate.").toEqual(
      [],
    );
    expect(focusChecks, "The operation views must retain focusable controls.").toBeGreaterThan(0);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} domain
 */
async function verifyJourney(page, domain) {
  const apiPath = `/api/v1/setup-journey?policyDomain=${encodeURIComponent(domain)}`;
  const body = await visitForJson(page, `/domains/${encodeURIComponent(domain)}/journey`, apiPath);
  const journey = journeyData(body, domain);
  const screen = await operationSurface(page, "domain-setup-journey", "detail", "domain-journey");
  await expect(screen.getByRole("heading", { name: `Setup journey for ${domain}` })).toBeVisible();
  const populated = screen.locator('[data-setup-journey="populated"]');
  await expect(populated).toHaveAttribute("data-ingest-mode", journey.ingestMode);
  const renderedSteps = populated.locator("[data-journey-step]");
  await expect(renderedSteps).toHaveCount(journey.steps.length);
  for (const [index, step] of journey.steps.entries()) {
    const rendered = renderedSteps.nth(index);
    await expect(rendered).toHaveAttribute("data-journey-step", step.id);
    await expect(rendered).toHaveAttribute("data-step-state", step.state);
    await expect(rendered.getByRole("heading", { name: step.title, exact: true })).toBeVisible();
    await expect(rendered).toContainText(step.detail);
    if (step.action === null) {
      await expect(rendered.getByRole("link")).toHaveCount(0);
    } else {
      await expect(
        rendered.getByRole("link", { name: step.action.label, exact: true }),
      ).toHaveAttribute("href", step.action.href);
    }
  }
  return assertPresentation(screen);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} domain
 */
async function verifySpfActivity(page, domain) {
  const apiPath = `/api/v1/spf-activity?policyDomain=${encodeURIComponent(domain)}&rangeDays=30`;
  const body = await visitForJson(
    page,
    `/domains/${encodeURIComponent(domain)}/spf-activity`,
    apiPath,
  );
  const activity = spfActivityData(body, domain);
  const screen = await operationSurface(page, "domain-spf-activity", "list", "domain-spf-activity");
  await expect(screen.getByRole("heading", { name: `SPF activity for ${domain}` })).toBeVisible();
  await expect(
    screen.getByRole("combobox", { name: "Observation window", exact: true }),
  ).toHaveValue("30");
  await expect(screen.getByRole("button", { name: /publish/iu })).toHaveCount(0);
  await expect(screen).toContainText("nothing is published");
  if (activity.terms.length === 0) {
    await expect(screen).toContainText("No attributable SPF mechanisms are available");
  } else {
    for (const term of activity.terms.slice(0, 3)) {
      await expect(screen.getByText(term.term, { exact: true }).first()).toBeVisible();
      await expect(screen).toContainText(spfEvidenceLabel(term.evidence));
      if (term.messageCount > 0) await expect(screen).toContainText(String(term.messageCount));
    }
    if (expectedV2) await assertScopedTable(screen, "SPF mechanism activity");
  }
  if (activity.prunePreview.record === null) {
    await expect(screen).toContainText("A preview is unavailable");
  } else {
    await expect(screen.getByLabel("SPF prune preview")).toContainText(
      activity.prunePreview.record,
    );
  }
  return assertPresentation(screen);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} domain
 */
async function verifyLockdown(page, domain) {
  const apiPath = `/api/v1/lockdown?policyDomain=${encodeURIComponent(domain)}`;
  const body = await visitForJson(page, `/domains/${encodeURIComponent(domain)}/lockdown`, apiPath);
  const guide = lockdownData(body, domain);
  const screen = await operationSurface(page, "domain-lockdown", "editor", "domain-lockdown");
  await expect(screen.getByRole("heading", { name: `Lock down ${domain}` })).toBeVisible();
  await expect(screen).toContainText("never publishes or changes DNS");
  await expect(screen.getByRole("button", { name: /^Publish/u })).toHaveCount(0);
  await expect(
    screen.getByRole("heading", { name: "Safe rollback before this domain sends again" }),
  ).toBeVisible();
  if (!guide.eligible) {
    await expect(screen).toContainText("This domain is not marked non-sending");
  } else {
    const records = screen.locator("[data-lockdown-record]");
    await expect(records).toHaveCount(guide.records.length);
    for (const record of guide.records) {
      const rendered = screen.locator(`[data-lockdown-record="${record.kind}"]`);
      await expect(rendered).toContainText(record.name);
      await expect(rendered).toContainText(record.value);
    }
    if (guide.verification === null) {
      await expect(screen).toContainText("No lockdown verification has completed yet");
    } else {
      await expect(screen.locator("[data-lockdown-status]")).toHaveAttribute(
        "data-lockdown-status",
        guide.verification.status,
      );
      await expect(screen).toContainText(lockdownStatusLabel(guide.verification.status));
    }
    await expect(
      screen.getByRole("button", { name: "Verify lockdown now", exact: true }),
    ).toBeVisible();
  }
  return assertPresentation(screen);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} domain
 */
async function verifyManagedRecords(page, domain) {
  const apiPath = `/api/v1/managed-records?policyDomain=${encodeURIComponent(domain)}`;
  const body = await visitForJson(
    page,
    `/domains/${encodeURIComponent(domain)}/managed-records`,
    apiPath,
  );
  const records = managedRecordsData(body, domain);
  const screen = await operationSurface(
    page,
    "domain-managed-records",
    "editor",
    "domain-managed-records",
  );
  await expect(
    screen.getByRole("heading", { name: `Managed records for ${domain}` }),
  ).toBeVisible();
  if (records.length === 0) {
    await expect(screen).toContainText("No record drift found");
  } else {
    const renderedRecords = screen.locator("[data-record-key]");
    await expect(renderedRecords).toHaveCount(records.length);
    for (const record of records.slice(0, 3)) {
      const rendered = screen.locator(`[data-record-key="${cssAttributeValue(record.recordKey)}"]`);
      await expect(rendered).toHaveAttribute("data-management", record.management);
      await expect(rendered).toContainText(record.recordName);
      await expect(rendered).toContainText(record.recordType);
      for (const value of record.previous.values) await expect(rendered).toContainText(value);
      for (const value of record.current.values) await expect(rendered).toContainText(value);
      if (record.management === "managed" && record.restore.available) {
        await expect(
          rendered.getByRole("button", { name: "Restore known-good value", exact: true }),
        ).toBeVisible();
      } else {
        await expect(
          rendered.getByRole("button", { name: "Restore known-good value" }),
        ).toHaveCount(0);
      }
    }
    const restorable = records.find(
      (record) => record.management === "managed" && record.restore.available,
    );
    if (expectedV2 && restorable !== undefined) {
      const rendered = screen.locator(
        `[data-record-key="${cssAttributeValue(restorable.recordKey)}"]`,
      );
      const restoreTrigger = rendered.getByRole("button", {
        name: "Restore known-good value",
        exact: true,
      });
      await restoreTrigger.click();
      const confirmation = page.getByRole("alertdialog", {
        name: "Restore the previous verified value?",
        exact: true,
      });
      await expect(confirmation).toBeVisible();
      await expect(confirmation).toBeFocused();
      await page.keyboard.press("Tab");
      expect(
        await confirmation.evaluate((owner) => owner.contains(document.activeElement)),
        "Native modal focus must remain inside the restore confirmation.",
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect(confirmation).toBeHidden();
      await expect(restoreTrigger).toBeFocused();
    }
  }
  return assertPresentation(screen);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} domain
 */
async function verifyDelegationExit(page, domain) {
  const apiPath = `/api/v1/domains/${encodeURIComponent(domain)}/exit`;
  const body = await visitForJson(page, `/domains/${encodeURIComponent(domain)}/exit`, apiPath);
  const bundle = exitBundleData(body, domain);
  const screen = await operationSurface(page, "delegation-exit", "detail", "delegation-exit");
  await expect(
    screen.getByRole("heading", { name: "Exit and portability", exact: true }),
  ).toBeVisible();
  await expect(
    screen.getByRole("button", { name: `Download exit bundle for ${domain}`, exact: true }),
  ).toBeVisible();
  const recordsTable = screen.getByRole("table", {
    name: "Complete direct mail-security records",
    exact: true,
  });
  await assertScopedHeaders(recordsTable);
  for (const record of bundle.directRecords) {
    await expect(recordsTable).toContainText(record.name);
    await expect(recordsTable).toContainText(record.type);
    await expect(recordsTable).toContainText(record.value);
  }
  if (expectedV2) {
    const [firstRecord, secondRecord] = bundle.directRecords;
    if (firstRecord === undefined || secondRecord === undefined) {
      throw new Error("The complete exit bundle did not contain two copyable records.");
    }
    const successfulCopy = recordsTable
      .getByRole("row")
      .filter({ hasText: firstRecord.name })
      .getByRole("button", {
        name: "Copy DNS value",
        exact: true,
      });
    await successfulCopy.click();
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem("wave45-copied-value")))
      .toBe(firstRecord.value);
    await expect(await copyStatus(page, successfulCopy)).toHaveText("Copied exactly.");

    await page.evaluate(() => sessionStorage.setItem("wave45-copy-failure", "1"));
    const failedCopy = recordsTable
      .getByRole("row")
      .filter({ hasText: secondRecord.name })
      .getByRole("button", {
        name: "Copy DNS value",
        exact: true,
      });
    await failedCopy.click();
    await expect(await copyStatus(page, failedCopy)).toContainText("Copy failed");
  }
  await expect(screen).toContainText(bundle.retainedData.mtaStsPolicy.policyUrl);
  await expect(screen).toContainText(bundle.retainedData.mtaStsPolicy.certificateHostname);
  const procedure = screen.locator("[data-action]");
  await expect(procedure).toHaveCount(bundle.procedure.length);
  for (const step of bundle.procedure) {
    await expect(screen.locator(`[data-action="${step.action}"]`)).toContainText(step.detail);
  }
  return assertPresentation(screen);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} control
 */
function copyStatus(page, control) {
  return control.getAttribute("aria-describedby").then((id) => {
    if (id === null) throw new Error("Copy control does not name its written status.");
    return page.locator(`[id="${cssAttributeValue(id)}"]`);
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} route
 * @param {string} apiPath
 * @returns {Promise<unknown>}
 */
async function visitForJson(page, route, apiPath) {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      `${new URL(response.url()).pathname}${new URL(response.url()).search}` === apiPath,
    { timeout: 30_000 },
  );
  const navigation = await page.goto(route, { waitUntil: "domcontentloaded" });
  expect(navigation?.ok()).toBe(true);
  const response = await responsePromise;
  expect(response.status(), "The authenticated operation GET must succeed.").toBe(200);
  return response.json();
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} screenName
 * @param {"detail" | "editor" | "list"} archetype
 * @param {string} markerName
 */
async function operationSurface(page, screenName, archetype, markerName) {
  const screen = page.locator(`[data-screen="${screenName}"]`);
  await expect(screen).toBeVisible({ timeout: 30_000 });
  const marker = `data-v2-${archetype}`;
  if (expectedV2) {
    await expect(screen).toHaveAttribute(marker, markerName);
  } else {
    await expect(screen).not.toHaveAttribute(marker);
  }
  return screen;
}

/** @param {import("@playwright/test").Locator} surface */
async function assertPresentation(surface) {
  const samples = await textContrast(surface);
  expect(samples, "An operation surface must include readable text.").not.toEqual([]);
  for (const sample of samples) {
    expect.soft(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
  }
  const geometry = await surface.evaluate((element) => ({
    surfaceWidth: element.getBoundingClientRect().width,
    parentWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: innerWidth,
  }));
  expect(geometry.surfaceWidth).toBeLessThanOrEqual(geometry.parentWidth + 1);
  expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth);

  const targets = surface.locator(
    'a[href]:visible, button:not([disabled]):visible, select:not([disabled]):visible, summary:visible, [tabindex="0"]:visible',
  );
  const count = Math.min(await targets.count(), 3);
  await surface.page().keyboard.press("Tab");
  for (let index = 0; index < count; index += 1) {
    const target = targets.nth(index);
    await target.focus();
    await expect(target).toBeFocused();
    const focus = await focusAppearance(target);
    expect
      .soft(focus.visible, "Focused operation control must have a visible indicator.")
      .toBe(true);
    await expect
      .poll(async () => (await focusAppearance(target)).contrast, {
        message: "Focused operation control must meet non-text contrast after its transition.",
      })
      .toBeGreaterThanOrEqual(3);
  }
  return count;
}

/**
 * @param {import("@playwright/test").Locator} surface
 * @param {string} name
 */
async function assertScopedTable(surface, name) {
  const table = surface.getByRole("table", { name, exact: true });
  await expect(table).toBeVisible();
  await assertScopedHeaders(table);
}

/** @param {import("@playwright/test").Locator} table */
async function assertScopedHeaders(table) {
  const headers = table.locator("thead th");
  expect(await headers.count()).toBeGreaterThan(0);
  expect(
    await headers.evaluateAll((nodes) =>
      nodes.every((node) => node.getAttribute("scope") === "col"),
    ),
  ).toBe(true);
}

/** @param {import("@playwright/test").Page} page */
async function monitoredDomains(page) {
  const body = await readJson(page, "/api/v1/domains", [200]);
  if (!isRecord(body) || !isRecord(body.data) || !Array.isArray(body.data.domains)) {
    throw new Error("The monitored-domain response was invalid.");
  }
  return body.data.domains.flatMap((candidate) => {
    if (!isRecord(candidate) || typeof candidate.domain !== "string" || candidate.domain === "")
      return [];
    return [
      {
        domain: candidate.domain,
        intentionallyNonSending: candidate.intentionallyNonSending === true,
      },
    ];
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {readonly { domain: string; intentionallyNonSending: boolean }[]} domains
 */
async function firstDomainWithExitBundle(page, domains) {
  for (const candidate of domains.slice(0, 24)) {
    const path = `/api/v1/domains/${encodeURIComponent(candidate.domain)}/exit`;
    const response = await page.request.get(path, {
      headers: { accept: "application/json", ...accessHeaders },
    });
    if (response.status() === 404) continue;
    expect(response.status(), "Delegation-exit discovery must return 200 or 404.").toBe(200);
    /** @type {unknown} */
    const body = await response.json();
    if (isExitBundleResponse(body, candidate.domain)) return candidate.domain;
  }
  throw new Error("No monitored domain has a complete delegation-exit bundle for populated proof.");
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} path
 * @param {readonly number[]} statuses
 * @returns {Promise<unknown>}
 */
async function readJson(page, path, statuses) {
  const response = await page.request.get(path, {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(statuses).toContain(response.status());
  return response.json();
}

/** @param {unknown} body @param {string} domain */
function journeyData(body, domain) {
  const data = okData(body);
  const ids = [
    "monitoring",
    "report-routing",
    "first-report",
    "source-classification",
    "enforcement-readiness",
  ];
  if (
    data.policyDomain !== domain ||
    !["central", "per-zone"].includes(String(data.ingestMode)) ||
    !Array.isArray(data.steps) ||
    data.steps.length !== ids.length
  )
    throw new Error("The setup-journey response was invalid.");
  const steps = data.steps.map((value, index) => {
    if (
      !isRecord(value) ||
      value.id !== ids[index] ||
      !["complete", "action-needed", "waiting", "unavailable"].includes(String(value.state)) ||
      typeof value.title !== "string" ||
      typeof value.detail !== "string" ||
      !(
        value.action === null ||
        (isRecord(value.action) &&
          typeof value.action.label === "string" &&
          typeof value.action.href === "string")
      )
    )
      throw new Error("The setup-journey step contract was invalid.");
    return {
      id: String(value.id),
      state: String(value.state),
      title: value.title,
      detail: value.detail,
      action:
        value.action === null
          ? null
          : { label: String(value.action.label), href: String(value.action.href) },
    };
  });
  return { ingestMode: String(data.ingestMode), steps };
}

/** @param {unknown} body @param {string} domain */
function spfActivityData(body, domain) {
  const data = okData(body);
  if (
    data.policyDomain !== domain ||
    !Array.isArray(data.terms) ||
    !Array.isArray(data.caveats) ||
    !isRecord(data.prunePreview) ||
    data.prunePreview.publishes !== false ||
    !(data.prunePreview.record === null || typeof data.prunePreview.record === "string")
  )
    throw new Error("The SPF-activity response was invalid.");
  const terms = data.terms.map((value) => {
    if (
      !isRecord(value) ||
      typeof value.term !== "string" ||
      !["observed", "none-observed", "unavailable", "not-authorizing"].includes(
        String(value.evidence),
      ) ||
      typeof value.messageCount !== "number"
    )
      throw new Error("The SPF-activity term contract was invalid.");
    return { term: value.term, evidence: String(value.evidence), messageCount: value.messageCount };
  });
  return { terms, prunePreview: { record: data.prunePreview.record } };
}

/** @param {unknown} body @param {string} domain */
function lockdownData(body, domain) {
  const data = okData(body);
  if (
    data.policyDomain !== domain ||
    typeof data.eligible !== "boolean" ||
    data.publicationMode !== "instructions-only" ||
    !Array.isArray(data.records) ||
    !(data.verification === null || isRecord(data.verification))
  )
    throw new Error("The lockdown response was invalid.");
  const records = data.records.map((value) => {
    if (
      !isRecord(value) ||
      !["mx-null", "spf", "dmarc"].includes(String(value.kind)) ||
      typeof value.name !== "string" ||
      typeof value.value !== "string"
    )
      throw new Error("The lockdown record contract was invalid.");
    return { kind: String(value.kind), name: value.name, value: value.value };
  });
  const verification = data.verification;
  if (
    verification !== null &&
    !["locked", "record-drift", "sending-observed", "unverified"].includes(
      String(verification.status),
    )
  ) {
    throw new Error("The lockdown verification contract was invalid.");
  }
  return {
    eligible: data.eligible,
    records,
    verification: verification === null ? null : { status: String(verification.status) },
  };
}

/** @param {unknown} body @param {string} domain */
function managedRecordsData(body, domain) {
  const data = okData(body);
  if (data.policyDomain !== domain || !Array.isArray(data.records)) {
    throw new Error("The managed-record response was invalid.");
  }
  return data.records.map((value) => {
    if (
      !isRecord(value) ||
      typeof value.recordKey !== "string" ||
      typeof value.recordName !== "string" ||
      typeof value.recordType !== "string" ||
      !["managed", "unmanaged"].includes(String(value.management)) ||
      !isObservation(value.previous) ||
      !isObservation(value.current) ||
      !isRecord(value.restore) ||
      typeof value.restore.available !== "boolean"
    )
      throw new Error("The managed-record item contract was invalid.");
    return {
      recordKey: value.recordKey,
      recordName: value.recordName,
      recordType: value.recordType,
      management: String(value.management),
      previous: value.previous,
      current: value.current,
      restore: { available: value.restore.available },
    };
  });
}

/** @param {unknown} body @param {string} domain */
function exitBundleData(body, domain) {
  const data = okData(body);
  if (!isRecord(data.bundle) || data.bundle.domain !== domain) {
    throw new Error("The delegation-exit response was invalid.");
  }
  const bundle = data.bundle;
  if (
    !Array.isArray(bundle.directRecords) ||
    !isRecord(bundle.retainedData) ||
    !isRecord(bundle.retainedData.mtaStsPolicy) ||
    !Array.isArray(bundle.procedure)
  ) {
    throw new Error("The delegation-exit response was invalid.");
  }
  const directRecords = bundle.directRecords.map((record) => {
    if (
      !isRecord(record) ||
      typeof record.name !== "string" ||
      typeof record.type !== "string" ||
      typeof record.value !== "string"
    ) {
      throw new Error("The delegation-exit record contract was invalid.");
    }
    return { name: record.name, type: record.type, value: record.value };
  });
  const policy = bundle.retainedData.mtaStsPolicy;
  if (typeof policy.policyUrl !== "string" || typeof policy.certificateHostname !== "string") {
    throw new Error("The delegation-exit policy contract was invalid.");
  }
  const procedure = bundle.procedure.map((step) => {
    if (!isRecord(step) || typeof step.action !== "string" || typeof step.detail !== "string") {
      throw new Error("The delegation-exit procedure contract was invalid.");
    }
    return { action: step.action, detail: step.detail };
  });
  return {
    directRecords,
    retainedData: {
      mtaStsPolicy: {
        policyUrl: policy.policyUrl,
        certificateHostname: policy.certificateHostname,
      },
    },
    procedure,
  };
}

/** @param {unknown} body @param {string} domain */
function isExitBundleResponse(body, domain) {
  if (
    !isRecord(body) ||
    body.status !== "ok" ||
    !isRecord(body.data) ||
    !isRecord(body.data.bundle)
  )
    return false;
  const bundle = body.data.bundle;
  return (
    bundle.domain === domain &&
    Array.isArray(bundle.directRecords) &&
    bundle.directRecords.length === 3 &&
    bundle.directRecords.every(
      (record) =>
        isRecord(record) &&
        typeof record.name === "string" &&
        typeof record.type === "string" &&
        typeof record.value === "string",
    ) &&
    isRecord(bundle.retainedData) &&
    isRecord(bundle.retainedData.mtaStsPolicy) &&
    typeof bundle.retainedData.mtaStsPolicy.policyUrl === "string" &&
    typeof bundle.retainedData.mtaStsPolicy.certificateHostname === "string" &&
    Array.isArray(bundle.procedure) &&
    bundle.procedure.every(
      (step) =>
        isRecord(step) && typeof step.action === "string" && typeof step.detail === "string",
    )
  );
}

/**
 * @param {unknown} value
 * @returns {value is { values: string[] }}
 */
function isObservation(value) {
  return (
    isRecord(value) &&
    Array.isArray(value.values) &&
    value.values.every((item) => typeof item === "string")
  );
}

/** @param {unknown} body */
function okData(body) {
  if (!isRecord(body) || body.status !== "ok" || !isRecord(body.data)) {
    throw new Error("The authenticated API response was invalid.");
  }
  return body.data;
}

/** @param {string} value */
function spfEvidenceLabel(value) {
  if (value === "observed") return "Observed traffic";
  if (value === "none-observed") return "None observed in this window";
  if (value === "not-authorizing") return "Does not authorize traffic";
  return "Attribution unavailable";
}

/** @param {string} value */
function lockdownStatusLabel(value) {
  if (value === "locked") return "Locked down";
  if (value === "record-drift") return "Lockdown records drifted";
  if (value === "sending-observed") return "Sending activity observed";
  return "Could not verify";
}

/** @param {string} value */
function cssAttributeValue(value) {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function readExpectation() {
  const value = process.env.WAVE45_EXPECT_DOMAIN_OPERATIONS_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_DOMAIN_OPERATIONS_V2 must be 0 or 1 when supplied.");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
