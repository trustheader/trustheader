import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

/** @type {readonly { label: string; destinations: readonly { label: string; path: string; origin?: string }[] }[]} */
const navigation = [
  {
    label: "Monitoring",
    destinations: [
      { label: "Overview", path: "/" },
      { label: "Domains", path: "/domains" },
      { label: "Reports", path: "/reports" },
      { label: "Assessments", path: "/assessments" },
      { label: "Sources", path: "/sources" },
      { label: "TLS delivery", path: "/tls" },
      { label: "Spoof incidents", path: "/incidents" },
      { label: "Registrations", path: "/registration" },
      { label: "Inbound analysis", path: "/inbound" },
    ],
  },
  {
    label: "Policy",
    destinations: [
      { label: "Rollout & enforcement", path: "/rollout" },
      { label: "Compliance evidence", path: "/compliance" },
    ],
  },
  {
    label: "Automation",
    destinations: [
      { label: "Alerts & notifications", path: "/alerts" },
      { label: "Scheduled exports", path: "/scheduled-exports" },
      { label: "Data export", path: "/data-export" },
      { label: "Relay", path: "/relay" },
    ],
  },
  {
    label: "Tools",
    destinations: [
      { label: "Spam check", path: "/spam-check" },
      { label: "Diagnostics", path: "/diagnostics" },
      { label: "Documentation", path: "/", origin: "https://docs.trustheader.app" },
    ],
  },
  {
    label: "Administration",
    destinations: [
      { label: "Access and roles", path: "/roles" },
      { label: "Audit log", path: "/audit" },
      { label: "Storage and usage", path: "/usage" },
      { label: "Retention", path: "/retention" },
      { label: "Pending changes", path: "/pending-changes" },
    ],
  },
];

for (const theme of themes) {
  test(`Sidebar navigation retains every enabled destination in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((preference) => {
      localStorage.setItem("trustheader-theme", preference);
    }, theme);

    /** @type {string[]} */
    const mutations = [];
    await page.route("**/api/**", async (route) => {
      if (route.request().method() === "GET") {
        await route.continue();
        return;
      }
      mutations.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
      await route.abort();
    });

    const domain = await firstMonitoredDomain(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const sidebar = page.getByRole("complementary", { name: "Application navigation" });
    await expect(sidebar).toBeVisible();
    const primaryNavigation = sidebar.getByRole("navigation", { name: "Primary navigation" });
    await expect(primaryNavigation).toBeVisible();
    await expect(primaryNavigation.locator(":scope > .nav-group")).toHaveCount(navigation.length);

    for (const group of navigation) {
      const trigger = primaryNavigation.getByRole("button", { name: group.label, exact: true });
      const controls = `navigation-group-${group.label}`;
      await expect(trigger).toHaveAttribute("aria-controls", controls);
      await expect(trigger).toHaveAttribute("aria-expanded", "true");

      const groupList = primaryNavigation.locator(`#${controls}`);
      await expect(groupList).toHaveCount(1);
      await expect(groupList.getByRole("link")).toHaveCount(group.destinations.length);
      for (const destination of group.destinations) {
        await expectPath(
          groupList.getByRole("link", { name: destination.label, exact: true }),
          destination.path,
          destination.origin,
        );
      }

      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(groupList).toHaveCount(0);
      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(groupList).toHaveCount(1);
    }

    const overview = primaryNavigation.getByRole("link", { name: "Overview", exact: true });
    await expect(overview).toHaveAttribute("aria-current", "page");
    await expect(primaryNavigation.locator('a[aria-current="page"]')).toHaveCount(1);
    await expectPath(page.getByRole("link", { name: "Search", exact: true }), "/search");

    await page.goto(`/reports?policyDomain=${encodeURIComponent(domain)}`, {
      waitUntil: "domcontentloaded",
    });
    const scope = page.getByRole("region", { name: "Reports domain scope", exact: true });
    await expect(scope).toBeVisible();
    await expect(scope.getByLabel("Domain scope", { exact: true })).toHaveValue(domain);
    await expect(scope.getByRole("button", { name: "Apply scope", exact: true })).toBeVisible();
    expect(mutations, "Shell evidence must not mutate the deployed service.").toEqual([]);
  });
}

/** @param {import("@playwright/test").Page} page */
async function firstMonitoredDomain(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domain = body?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for the scope-selector proof.");
  }
  return domain;
}

/** @param {import("@playwright/test").Locator} link @param {string} path @param {string} [origin] */
async function expectPath(link, path, origin = "https://console.invalid") {
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  expect(href, `Missing href for ${path}`).not.toBeNull();
  const target = new URL(href ?? "", "https://console.invalid");
  expect(target.origin).toBe(origin);
  expect(target.pathname).toBe(path);
}
