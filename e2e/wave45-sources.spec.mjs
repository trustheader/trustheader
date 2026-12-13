import process from "node:process";

import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const expectedSourcesV2 = readSourcesV2Expectation();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly (readonly ["light" | "dark", "desktop" | "narrow", { width: number; height: number }])[]} */
const appearances = [
  ["light", "desktop", { width: 1440, height: 900 }],
  ["dark", "desktop", { width: 1440, height: 900 }],
  ["light", "narrow", { width: 390, height: 844 }],
  ["dark", "narrow", { width: 390, height: 844 }],
];

for (const [theme, viewportName, viewport] of appearances) {
  test(`Sources retains genuine inventory and detail evidence in ${theme} at ${viewportName} width`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    const candidate = await discoverPopulatedSource(page);
    const sourceHref = `/sources/${encodeURIComponent(candidate.address.ip)}`;
    const response = await page.goto("/sources", { waitUntil: "domcontentloaded" });
    expect(response?.ok()).toBe(true);

    const screen = page.locator('[data-screen="sources"][data-source-model="named-entities"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(
      screen.getByRole("heading", { name: "Sending sources", exact: true }),
    ).toBeVisible();
    await expect(screen).not.toContainText("Sources by network");

    const v2List = screen.locator('[data-v2-list="sources"]');
    const row = expectedSourcesV2
      ? await assertV2Inventory(v2List, candidate, sourceHref)
      : await assertLegacyInventory(screen, v2List, candidate, sourceHref);
    await assertOriginSummary(row, candidate.entity.name, candidate.origins);
    const legend = page.getByRole("region", { name: "How reports were included", exact: true });
    await expect(legend).toHaveCount(1);
    await expect(legend).toContainText("this does not verify the receipt");

    const decisionControl = row.getByRole("combobox", {
      name: `Decision for ${candidate.entity.name}`,
      exact: true,
    });
    await expect(decisionControl).toBeVisible();
    await expect(decisionControl).toHaveValue(candidate.entity.decision);
    expect(
      await decisionControl
        .locator("option")
        .evaluateAll((options) => options.map((option) => option.getAttribute("value"))),
    ).toEqual(["uncategorized", "authorized", "unauthorized", "forwarder", "suspicious"]);
    await decisionControl.focus();
    await expect(decisionControl).toBeFocused();
    expect((await focusAppearance(decisionControl)).visible).toBe(true);

    const readableText = await textContrast(screen);
    expect(readableText.length, "Sources must have readable inventory text").toBeGreaterThan(0);
    for (const contrast of readableText) {
      expect(contrast, "Sources inventory text must meet WCAG AA contrast").toBeGreaterThanOrEqual(
        4.5,
      );
    }
    await expectDocumentContained(page, "Sources inventory");

    const sourceLink = row.locator(`a[href="${sourceHref}"]`).first();
    if (!(await sourceLink.isVisible())) {
      const disclosure = row.locator("summary").first();
      await expect(disclosure).toBeVisible();
      await disclosure.click();
    }
    await expect(sourceLink).toBeVisible();
    await sourceLink.click();
    await expect(page).toHaveURL(/\/sources\/[^/]+$/u);

    const detailScreen = page.locator('[data-screen="sources"]');
    await expect(detailScreen).toBeVisible({ timeout: 30_000 });
    await expect(
      detailScreen.getByRole("heading", { name: candidate.address.ip, exact: true }),
    ).toBeVisible();

    const v2Detail = detailScreen.locator('[data-v2-detail="sources"]');
    if (expectedSourcesV2) {
      await expect(v2Detail).toHaveCount(1);
    } else {
      await expect(v2Detail).toHaveCount(0);
    }

    const sourceActions = detailScreen.getByLabel("Source actions", { exact: true });
    await expect(sourceActions).toBeVisible();
    for (const label of ["Approve source", "Mute 30d", "Add tag or note", "Mark third-party"]) {
      await expect(sourceActions.getByRole("button", { name: label, exact: true })).toHaveCount(1);
    }

    const forwarding = detailScreen.locator('[data-forwarded-mail-explanation=""]');
    await expect(forwarding).toBeVisible();
    await expect(forwarding).toHaveAttribute(
      "data-forwarded-mail-kind",
      /^(benign-forwarding|signature-breaking-intermediary|spoofing-evidence|unresolved)$/u,
    );
    await expect(
      forwarding.getByRole("heading", { name: "Why SPF fails after forwarding", exact: true }),
    ).toBeVisible();
    await expect(
      forwarding.getByRole("heading", {
        name: "Evidence behind this classification",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      forwarding.getByRole("heading", { name: "What to do", exact: true }),
    ).toBeVisible();
    await expect(
      detailScreen.getByRole("button", { name: "Confirm classification", exact: true }),
    ).toHaveCount(1);
    await expect(
      detailScreen.getByRole("button", { name: "Reject classification", exact: true }),
    ).toHaveCount(1);

    if (candidate.needsRemediation) {
      await expect(detailScreen.locator("#platform-remediation")).toBeVisible();
    }

    if (expectedSourcesV2) {
      const authenticationTab = detailScreen.getByRole("tab", {
        name: "Authentication",
        exact: true,
      });
      await expect(authenticationTab).toBeVisible();
      await authenticationTab.click();
      await expect(authenticationTab).toHaveAttribute("aria-selected", "true");
    }

    const historyTable = detailScreen.getByRole("table", {
      name: `Retained report rows for ${candidate.address.ip}`,
      exact: true,
    });
    await expect(historyTable).toBeVisible();
    const sourceHistoryRow = historyTable
      .locator(
        `tbody tr [data-report-inclusion-origin="${candidate.historyPoint.inclusionOrigin}"]`,
      )
      .filter({ hasText: originLabel(candidate.historyPoint.inclusionOrigin) })
      .first()
      .locator("xpath=ancestor::tr[1]");
    await expect(sourceHistoryRow).toBeVisible();
    await expect(sourceHistoryRow).toContainText(candidate.historyPoint.policyDomain);
    await expect(sourceHistoryRow).toContainText(String(candidate.historyPoint.messageCount));
    await expect(sourceHistoryRow).toContainText(
      originLabel(candidate.historyPoint.inclusionOrigin),
    );

    const headers = historyTable.locator("th");
    expect(await headers.count(), "Source history must retain table headers").toBeGreaterThan(0);
    expect(
      await headers.evaluateAll((nodes) => nodes.every((node) => node.hasAttribute("scope"))),
    ).toBe(true);

    const historyWrapper = detailScreen.locator(
      '[aria-label="Scrollable source authentication history"]',
    );
    await expect(historyWrapper).toBeVisible();
    await expect(historyWrapper).toHaveAttribute("tabindex", "0");
    await page.keyboard.press("Tab");
    await historyWrapper.focus();
    await expect(historyWrapper).toBeFocused();
    const historyFocus = await focusAppearance(historyWrapper);
    expect(historyFocus.visible, "Source history needs a visible focus indicator").toBe(true);
    expect(
      historyFocus.contrast,
      "Source history focus indicator must meet WCAG non-text contrast",
    ).toBeGreaterThanOrEqual(3);
    await expectDocumentContained(page, "Source detail");
  });
}

/**
 * @typedef {{ authenticallyIncluded: number; operatorIncluded: number; unassessed: number }} OriginCounts
 * @typedef {{ ip: string; messageCount: number; [key: string]: unknown }} SourceAddress
 * @typedef {{ name: string; decision: string; messageCount: number; addresses: unknown[]; authenticityOrigins?: unknown; compliancePercent?: unknown; [key: string]: unknown }} SourceEntity
 * @typedef {{ messageCount: number; policyDomain: string; inclusionOrigin: "authentically-included" | "operator-included" | "unassessed"; [key: string]: unknown }} HistoryPoint
 * @typedef {{ address: SourceAddress; entity: SourceEntity; historyPoint: HistoryPoint; needsRemediation: boolean; origins: OriginCounts }} SourceCandidate
 */

/**
 * @param {import("@playwright/test").Locator} screen
 * @param {import("@playwright/test").Locator} v2List
 * @param {SourceCandidate} candidate
 * @param {string} sourceHref
 */
async function assertLegacyInventory(screen, v2List, candidate, sourceHref) {
  await expect(v2List).toHaveCount(0);
  const inventory = screen.getByRole("list", { name: "Named sending sources", exact: true });
  await expect(inventory).toBeVisible();
  await expect(inventory.locator("table")).toHaveCount(0);
  const rows = inventory.getByRole("listitem");
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  const row = inventory.locator(`article:has(a[href="${sourceHref}"])`).first();
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(candidate.entity.name);
  await expect(row).toContainText(messageLabel(candidate.entity.messageCount));
  await expect(row.locator(".status-pill")).toHaveCount(1);
  return row;
}

/**
 * @param {import("@playwright/test").Locator} v2List
 * @param {SourceCandidate} candidate
 * @param {string} sourceHref
 */
async function assertV2Inventory(v2List, candidate, sourceHref) {
  await expect(v2List).toHaveCount(1);
  const table = v2List.getByRole("table", { name: "Named sending sources", exact: true });
  await expect(table).toBeVisible();
  const rows = table.locator("tbody tr");
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  const headers = table.locator("thead th");
  expect(await headers.count(), "Sources list must expose column headers").toBeGreaterThan(0);
  expect(
    await headers.evaluateAll((nodes) =>
      nodes.every((node) => node.getAttribute("scope") === "col"),
    ),
  ).toBe(true);

  const row = table.locator(`tbody tr:has(a[href="${sourceHref}"])`).first();
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(candidate.entity.name);
  await expect(row).toContainText(formatCount(candidate.entity.messageCount));
  await expect(row.locator('[data-v2-status-word="source"]')).toHaveCount(1);
  await expect(row.locator('[data-slot="meter"]')).toHaveCount(1);

  const wrapper = v2List;
  await expect(wrapper).toHaveCount(1);
  await expect(wrapper).toHaveAttribute("role", "region");
  await expect(wrapper).toHaveAttribute("aria-label", "Scrollable sending sources");
  await expect(wrapper).toHaveAttribute("tabindex", "0");
  return row;
}

/**
 * @param {import("@playwright/test").Locator} row
 * @param {string} subject
 * @param {OriginCounts} origins
 */
async function assertOriginSummary(row, subject, origins) {
  // An unresolved entity can have the same name as its address; inspect the entity summary.
  const summary = row
    .getByLabel(`${subject} report inclusion`, { exact: true })
    .and(
      row.locator("[data-report-inclusion-origins]:not(details [data-report-inclusion-origins])"),
    );
  await expect(summary).toHaveCount(1);
  /** @type {readonly (readonly [string, number])[]} */
  const originRows = [
    ["Authentically included", origins.authenticallyIncluded],
    ["Operator included", origins.operatorIncluded],
    ["Unassessed", origins.unassessed],
  ];
  for (const [label, count] of originRows) {
    await expect(summary).toContainText(label);
    await expect(summary).toContainText(messageLabel(count));
  }
  await expect(summary).not.toContainText("this does not verify the receipt");
}

/**
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<SourceCandidate>}
 */
async function discoverPopulatedSource(page) {
  const entityData = await getApiData(page, "/api/v1/source-entities");
  const entities = Array.isArray(entityData.entities) ? entityData.entities : [];
  let probes = 0;

  for (const entity of entities) {
    if (!isPopulatedEntity(entity)) continue;
    const origins = inclusionOrigins(entity.authenticityOrigins);
    if (origins === null || originTotal(origins) <= 0) continue;

    for (const address of entity.addresses) {
      if (!isPopulatedAddress(address)) continue;
      probes += 1;
      if (probes > 24) {
        throw new Error("Sources proof exhausted its bounded retained-detail discovery budget.");
      }
      const sourceData = await getApiData(
        page,
        `/api/v1/sources/${encodeURIComponent(address.ip)}`,
      );
      const result = isRecord(sourceData.source) ? sourceData.source : null;
      const detail = result !== null && isRecord(result.data) ? result.data : null;
      const history = detail !== null && Array.isArray(detail.history) ? detail.history : [];
      const historyPoint = history.find(isProvenanceHistoryPoint);
      if (historyPoint === undefined) continue;
      const needsRemediation =
        (typeof entity.compliancePercent === "number" && entity.compliancePercent < 100) ||
        history.some(isDmarcFailure);
      return { address, entity, historyPoint, needsRemediation, origins };
    }
  }
  throw new Error(
    "Sources proof requires a genuine populated entity with retained, provenance-labelled detail.",
  );
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} path
 * @returns {Promise<Record<string, unknown>>}
 */
async function getApiData(page, path) {
  const response = await page.request.get(path, {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok(), `GET ${path} must succeed`).toBe(true);
  /** @type {unknown} */
  const body = await response.json();
  if (!isRecord(body) || body.status !== "ok" || !isRecord(body.data)) {
    throw new Error("Sources proof received an invalid authenticated API response.");
  }
  return body.data;
}

/**
 * @param {unknown} value
 * @returns {value is SourceEntity}
 */
function isPopulatedEntity(value) {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    value.name !== "" &&
    typeof value.decision === "string" &&
    typeof value.messageCount === "number" &&
    Number.isSafeInteger(value.messageCount) &&
    value.messageCount > 0 &&
    Array.isArray(value.addresses) &&
    value.addresses.length > 0
  );
}

/**
 * @param {unknown} value
 * @returns {value is SourceAddress}
 */
function isPopulatedAddress(value) {
  return (
    isRecord(value) &&
    typeof value.ip === "string" &&
    value.ip !== "" &&
    typeof value.messageCount === "number" &&
    Number.isSafeInteger(value.messageCount) &&
    value.messageCount > 0
  );
}

/**
 * @param {unknown} value
 * @returns {value is HistoryPoint}
 */
function isProvenanceHistoryPoint(value) {
  return (
    isRecord(value) &&
    typeof value.messageCount === "number" &&
    Number.isSafeInteger(value.messageCount) &&
    value.messageCount > 0 &&
    typeof value.policyDomain === "string" &&
    value.policyDomain !== "" &&
    typeof value.inclusionOrigin === "string" &&
    ["authentically-included", "operator-included", "unassessed"].includes(value.inclusionOrigin)
  );
}

/** @param {unknown} value */
function isDmarcFailure(value) {
  return (
    isRecord(value) &&
    String(value.dkimEvaluated).toLowerCase() === "fail" &&
    String(value.spfEvaluated).toLowerCase() === "fail"
  );
}

/**
 * @param {unknown} value
 * @returns {OriginCounts | null}
 */
function inclusionOrigins(value) {
  if (
    !isRecord(value) ||
    !nonnegativeInteger(value.authenticallyIncluded) ||
    !nonnegativeInteger(value.operatorIncluded) ||
    !nonnegativeInteger(value.unassessed)
  ) {
    return null;
  }
  return {
    authenticallyIncluded: value.authenticallyIncluded,
    operatorIncluded: value.operatorIncluded,
    unassessed: value.unassessed,
  };
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function nonnegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** @param {OriginCounts} origins */
function originTotal(origins) {
  return origins.authenticallyIncluded + origins.operatorIncluded + origins.unassessed;
}

/** @param {HistoryPoint["inclusionOrigin"]} value */
function originLabel(value) {
  if (value === "authentically-included") return "Authentically included";
  if (value === "operator-included") return "Operator included";
  return "Unassessed";
}

/** @param {number} value */
function messageLabel(value) {
  return `${formatCount(value)} ${value === 1 ? "message" : "messages"}`;
}

/** @param {number} value */
function formatCount(value) {
  return Number(value).toLocaleString("en-GB");
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} surface
 */
async function expectDocumentContained(page, surface) {
  const geometry = await page.evaluate(() => ({
    innerWidth: globalThis.innerWidth,
    scrollWidth: globalThis.document.documentElement.scrollWidth,
  }));
  expect(geometry.scrollWidth, `${surface} must not overflow the document`).toBeLessThanOrEqual(
    geometry.innerWidth,
  );
}

/** @param {import("@playwright/test").Locator} locator */
async function focusAppearance(locator) {
  const appearance = await locator.evaluate((element) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d", { colorSpace: "srgb" });
      if (context === null) throw new Error("Canvas color measurement is unavailable.");
      /** @type {string[]} */
      const colors = [];
      /** @type {Element | null} */
      let current = node;
      while (current !== null) {
        colors.push(globalThis.getComputedStyle(current).backgroundColor);
        current = current.parentElement;
      }
      context.fillStyle = "white";
      context.fillRect(0, 0, 1, 1);
      for (const color of colors.reverse()) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      }
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      return `rgb(${red}, ${green}, ${blue})`;
    };
    const style = globalThis.getComputedStyle(element);
    const background = effectiveBackground(
      Number.parseFloat(style.outlineOffset) > 0 ? (element.parentElement ?? element) : element,
    );
    const outlineVisible =
      style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0;
    const borderVisible = Number.parseFloat(style.borderWidth) > 0;
    const foreground = outlineVisible ? style.outlineColor : style.borderColor;
    return {
      background,
      foreground,
      visible: outlineVisible || borderVisible,
    };
  });
  return {
    contrast: contrastRatio(appearance.foreground, appearance.background),
    visible: appearance.visible,
  };
}

/** @param {import("@playwright/test").Locator} locator */
async function textContrast(locator) {
  const pairs = await locator
    .locator("h1, h2, h3, p, label, th, td, dt, dd, summary, select, code, span")
    .evaluateAll((nodes) => {
      /** @param {Element} node */
      const effectiveBackground = (node) => {
        const canvas = globalThis.document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d", { colorSpace: "srgb" });
        if (context === null) throw new Error("Canvas color measurement is unavailable.");
        /** @type {string[]} */
        const colors = [];
        /** @type {Element | null} */
        let current = node;
        while (current !== null) {
          colors.push(globalThis.getComputedStyle(current).backgroundColor);
          current = current.parentElement;
        }
        context.fillStyle = "white";
        context.fillRect(0, 0, 1, 1);
        for (const color of colors.reverse()) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        }
        const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
        return `rgb(${red}, ${green}, ${blue})`;
      };
      return nodes
        .filter((node) => {
          const bounds = node.getBoundingClientRect();
          const style = globalThis.getComputedStyle(node);
          return (
            node.textContent?.trim() &&
            bounds.width > 0 &&
            bounds.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none" &&
            Number.parseFloat(style.opacity) === 1
          );
        })
        .map((node) => ({
          background: effectiveBackground(node),
          foreground: globalThis.getComputedStyle(node).color,
        }));
    });
  return pairs.map(({ background, foreground }) => contrastRatio(foreground, background));
}

/**
 * @param {string} foreground
 * @param {string} background
 */
function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** @param {string} value */
function relativeLuminance(value) {
  const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
  if (value.startsWith("oklch(") || value.startsWith("oklab(")) {
    const [lightness = 0, chroma = 0, hue = 0] = numbers;
    const radians = (hue * Math.PI) / 180;
    const a = value.startsWith("oklab(") ? chroma : chroma * Math.cos(radians);
    const b = value.startsWith("oklab(") ? hue : chroma * Math.sin(radians);
    const l0 = lightness + 0.3963377774 * a + 0.2158037573 * b;
    const m0 = lightness - 0.1055613458 * a - 0.0638541728 * b;
    const s0 = lightness - 0.0894841775 * a - 1.291485548 * b;
    const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ].map((channel) => Math.max(0, Math.min(1, channel)));
    const [red = 0, green = 0, blue = 0] = rgb;
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }
  const rgb = value.startsWith("color(srgb")
    ? numbers.slice(0, 3)
    : numbers.slice(0, 3).map((channel) => channel / 255);
  const weights = [0.2126, 0.7152, 0.0722];
  return rgb
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
    .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
}

function readSourcesV2Expectation() {
  const value = process.env.WAVE45_EXPECT_SOURCES_V2?.trim();
  if (value === undefined || value === "") return true;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error("WAVE45_EXPECT_SOURCES_V2 must be 0 or 1 when supplied.");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
