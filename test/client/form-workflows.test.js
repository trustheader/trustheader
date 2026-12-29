import { chromium, expect as browserExpect } from "@playwright/test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

let preview;
let browser;
let origin;
const domainName = "dispatch.example.invalid";
const fieldMessage = "That domain is already monitored.";
const dateMessage = "Choose a different first reporting date.";

beforeAll(async () => {
  // Serve the actual app and styles, but not the Worker or its bindings.
  preview = await createServer({
    configFile: false,
    plugins: [tailwindcss(), react()],
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await preview.listen();
  const address = preview.httpServer.address();
  if (!address || address.address !== "127.0.0.1") throw new Error("Expected loopback preview");
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
}, 30000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await preview?.close();
  }
});

async function fixturePage({ width = 1450, domains = [{ domain: domainName }], create, get } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  const posts = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const method = request.method();
    if (method === "GET") {
      if (get) {
        const custom = get(url.pathname + url.search);
        if (custom !== undefined) return route.fulfill(custom);
      }
      if (url.pathname === "/api/v1/instance") return success({ demoMode: false });
      if (url.pathname === "/api/v1/domains") return success({ domains });
      if (url.pathname === "/api/v1/relay") return success({ credentials: [] });
      if (url.pathname === "/api/v1/scheduled-exports") return success({ schedules: [] });
      return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
    }
    if (method !== "POST" || create?.path !== url.pathname) return route.abort();
    const payload = request.postDataJSON();
    posts.push(payload);
    return route.fulfill(create.reply(posts.length, payload));

    function success(data) {
      return route.fulfill({ json: { apiVersion: "v1", status: "ok", data } });
    }
  });
  return { page, posts };
}

function invalid(detail) {
  return {
    status: 400,
    json: {
      apiVersion: "v1",
      status: "error",
      error: { code: "invalid-request", message: "Request input is invalid", detail },
    },
  };
}

it.each([1450, 390])(
  "shows the API field error and keeps Add domain in place at %ipx",
  async (width) => {
    const { page, posts } = await fixturePage({
      width,
      create: {
        path: "/api/v1/domains",
        reply: (count) =>
          invalid(count <= 2 ? { domain: fieldMessage } : { other: "Not a known field." }),
      },
    });
    try {
      await page.goto(`${origin}/domains/new`);
      const control = page.getByRole("textbox", { name: "Monitored domain", exact: true });
      const submit = page.getByRole("button", { name: "Add domain", exact: true });
      await control.fill(`https://${domainName}/mail/setup?tab=reports#start`);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await submit.scrollIntoViewIfNeeded();
      const initial = await submit.boundingBox();
      expect(initial).not.toBeNull();
      await submit.click();
      await browserExpect(control).toHaveAccessibleDescription(
        `If you paste a web address, only the domain is kept. ${fieldMessage}`,
      );
      await browserExpect(control).toBeFocused();
      await browserExpect(control).toHaveAttribute("aria-invalid", "true");
      await browserExpect(control).toHaveValue(domainName);
      expect(posts).toEqual([{ domain: domainName, ingestMode: "central" }]);
      expect(await submit.boundingBox()).toEqual(initial);
      await browserExpect(
        page.getByText("Choose how reports reach the platform.", { exact: true }),
      ).toHaveCount(1);
      await browserExpect(page.getByText(/is now monitored/u)).toHaveCount(0);

      // Enter keeps focus on this field; a new focus event cannot announce the error.
      await control.press("Enter");
      await browserExpect(page.getByRole("alert")).toHaveText(fieldMessage);
      await browserExpect(control).toBeFocused();
      expect(posts).toHaveLength(2);

      await control.fill("secondary.example.invalid");
      await browserExpect(control).not.toHaveAttribute("aria-invalid", "true");
      await submit.click();
      await browserExpect(
        page.getByRole("alert").filter({ hasText: "Request input is invalid" }),
      ).toBeVisible();
      await browserExpect(control).not.toHaveAttribute("aria-invalid", "true");
      await browserExpect(control).toHaveValue("secondary.example.invalid");
      await browserExpect(page.getByText(/is now monitored/u)).toHaveCount(0);
    } finally {
      await page.close();
    }
  },
  30000,
);

it("offers monitored sending domains without choosing one on the operator's behalf", async () => {
  const { page, posts } = await fixturePage({
    create: { path: "/api/v1/relay", reply: () => invalid({}) },
  });
  try {
    await page.goto(`${origin}/relay`);
    const select = page.getByRole("combobox", { name: "Sending domain", exact: true });
    await browserExpect(
      select.getByRole("option", { name: domainName, exact: true }),
    ).toBeAttached();
    await browserExpect(select).toHaveValue("");
    await select.selectOption(domainName);
    await page.getByLabel("Allowed envelope recipient").fill("inbox@example.invalid");
    await page.getByRole("button", { name: "Issue credential" }).click();
    await browserExpect(
      page.getByRole("alert").filter({ hasText: "Request input is invalid" }),
    ).toBeVisible();
    expect(posts).toEqual([
      {
        action: "issue",
        fromDomain: domainName,
        envelopeAllowlist: ["inbox@example.invalid"],
        rateLimitPerMinute: 5,
      },
    ]);
    await browserExpect(page.getByText("New credential", { exact: true })).toHaveCount(0);
  } finally {
    await page.close();
  }
}, 30000);

it("keeps the selected schedule format and announces the rejected date beside its control", async () => {
  const { page, posts } = await fixturePage({
    create: {
      path: "/api/v1/scheduled-exports",
      reply: (count) =>
        count === 1
          ? invalid({ anchorAt: dateMessage })
          : { status: 201, json: { apiVersion: "v1", status: "ok", data: {} } },
    },
  });
  try {
    await page.goto(`${origin}/scheduled-exports`);
    await page.getByRole("button", { name: "Create schedule", exact: true }).click();
    const form = page.getByRole("form", { name: "Create schedule", exact: true });
    const format = form.getByRole("combobox", { name: "Format", exact: true });
    await browserExpect(
      format.getByRole("option", { name: "Formatted HTML", exact: true }),
    ).toBeAttached();
    await format.selectOption("json");
    const date = form.getByLabel("First reporting date", { exact: true });
    await date.fill("2026-12-14");
    await browserExpect(date).toHaveAccessibleDescription("14 December 2026 UTC");
    await form.getByRole("button", { name: "Create schedule", exact: true }).click();
    await browserExpect(date).toHaveAccessibleDescription(`14 December 2026 UTC ${dateMessage}`);
    await browserExpect(date).toBeFocused();
    await browserExpect(format).toHaveValue("json");
    expect(posts).toEqual([
      {
        scope: { kind: "all-domains" },
        cadence: { unit: "week", interval: 1, atUtc: "07:00", weekday: 1 },
        anchorAt: "2026-12-14T07:00:00.000Z",
        enabled: true,
        emailChannelId: null,
        outputFormat: "json",
      },
    ]);
    await form.getByRole("button", { name: "Create schedule", exact: true }).click();
    await browserExpect(form.getByRole("alert")).toHaveText(
      "The schedule could not be confirmed. Refresh before trying again.",
    );
    expect(posts).toHaveLength(2);
    await browserExpect(format).toHaveValue("json");
    await browserExpect(page.getByText("Scheduled export created.", { exact: true })).toHaveCount(
      0,
    );
  } finally {
    await page.close();
  }
}, 30000);

function createdDomainDetail(domain, ingestMode) {
  return {
    status: 201,
    json: {
      apiVersion: "v1",
      status: "ok",
      data: {
        domain: {
          domain,
          ingestMode,
          reportAddress:
            ingestMode === "per-zone" ? `dmarc@${domain}` : `r-token@reports.example.invalid`,
          isActive: true,
          intentionallyNonSending: null,
          health: null,
          requiredRecords: [],
          recommendation: null,
          verification: null,
          removal: { summary: "Reports and assessments are retained." },
        },
        authorizationPublication: { status: "not-required" },
      },
    },
  };
}

it("opens an editable add form from an unmonitored subdomain without enrolling it", async () => {
  const { page, posts } = await fixturePage({
    get: (path) => {
      if (path === `/api/v1/domains/${domainName}`) {
        const { domain } = createdDomainDetail(domainName, "central").json.data;
        return { json: { apiVersion: "v1", status: "ok", data: { domain } } };
      }
      return path === "/api/v1/subdomains?policyDomain=example.invalid"
        ? {
            json: {
              status: "ok",
              data: {
                policyDomain: "example.invalid",
                inventory: [
                  {
                    subdomain: domainName,
                    monitored: false,
                    provenance: ["report"],
                    firstObservedAt: "2026-08-23T10:00:00.000Z",
                    lastObservedAt: "2026-08-23T10:00:00.000Z",
                    coverage: { status: "ancestor-policy", policyDomain: "example.invalid" },
                  },
                ],
                inventoryTruncated: false,
                certificateTransparencyCoverage: "persisted-observations-only",
              },
            },
          }
        : undefined;
    },
    create: { path: "/api/v1/domains", reply: () => invalid({ domain: fieldMessage }) },
  });
  try {
    await page.goto(`${origin}/domains/example.invalid/subdomains`);
    await page.getByRole("link", { name: `Add monitored domain: ${domainName}` }).click();
    await browserExpect(page).toHaveURL(`${origin}/domains/new?domain=${domainName}`);
    const field = page.getByRole("textbox", { name: "Monitored domain", exact: true });
    await browserExpect(field).toHaveValue(domainName);
    await field.fill("another.example.invalid");
    await browserExpect(field).toHaveValue("another.example.invalid");
    await page.getByRole("radio", { name: /Per-domain routing/u }).check();

    await page.goto(`${origin}/domains/new/?domain=${domainName}`);
    await browserExpect(field).toHaveValue(domainName);
    await field.fill("another.example.invalid");
    await browserExpect(field).toHaveValue("another.example.invalid");

    await page.goto(`${origin}/domains/${domainName}/?domain=another.example.invalid`);
    await browserExpect(
      page.getByRole("heading", { name: `DNS records for ${domainName}`, exact: true }),
    ).toBeVisible();
    await browserExpect(field).toHaveCount(0);
    expect(posts).toEqual([]);
  } finally {
    await page.close();
  }
}, 30000);

it("keeps the records redirect and links to setup from the post-add notice", async () => {
  const { page, posts } = await fixturePage({
    domains: [],
    create: {
      path: "/api/v1/domains",
      reply: (_count, payload) => createdDomainDetail(payload.domain, payload.ingestMode),
    },
  });
  try {
    await page.goto(`${origin}/domains/new`);
    await page.getByRole("textbox", { name: "Monitored domain", exact: true }).fill(domainName);
    await page.getByRole("button", { name: "Add domain", exact: true }).click();

    await browserExpect(page).toHaveURL(`${origin}/domains/${domainName}`);
    const notice = page.getByRole("status").filter({ hasText: `${domainName} is now monitored` });
    await browserExpect(notice.getByRole("link", { name: "Open setup journey" })).toHaveAttribute(
      "href",
      `/domains/${domainName}/journey`,
    );
    expect(posts).toEqual([{ domain: domainName, ingestMode: "central" }]);
  } finally {
    await page.close();
  }
}, 30000);

it("stays on the add view for repeat adds and records each domain outcome", async () => {
  const { page, posts } = await fixturePage({
    create: {
      path: "/api/v1/domains",
      reply: (_count, payload) =>
        payload.domain === "duplicate.example.invalid"
          ? invalid({ domain: fieldMessage })
          : createdDomainDetail(payload.domain, payload.ingestMode),
    },
  });
  try {
    await page.goto(`${origin}/domains/new`);
    const control = page.getByRole("textbox", { name: "Monitored domain", exact: true });
    const addAnother = page.getByRole("button", { name: "Add and add another", exact: true });
    await browserExpect(addAnother).toBeVisible();

    await page.getByRole("radio", { name: /Per-domain routing/u }).check();
    await control.fill("https://first.example.invalid/setup");
    await addAnother.click();

    await browserExpect(control).toHaveValue("");
    await browserExpect(control).toBeFocused();
    await browserExpect(page.getByRole("radio", { name: /Per-domain routing/u })).toBeChecked();
    expect(new URL(page.url()).pathname).toBe("/domains/new");

    const outcomes = page.getByRole("region", { name: "Domain outcomes", exact: true });
    await browserExpect(outcomes).toContainText("first.example.invalid");
    await browserExpect(
      outcomes.getByRole("link", { name: "Open records for first.example.invalid", exact: true }),
    ).toHaveAttribute("href", "/domains/first.example.invalid");

    await control.fill("duplicate.example.invalid");
    await addAnother.click();
    await browserExpect(control).toHaveValue("duplicate.example.invalid");
    await browserExpect(control).toHaveAttribute("aria-invalid", "true");
    await browserExpect(control).toBeFocused();
    await browserExpect(control).toHaveAccessibleDescription(
      `If you paste a web address, only the domain is kept. ${fieldMessage}`,
    );

    await control.fill("second.example.invalid");
    await addAnother.click();
    await browserExpect(control).toHaveValue("");
    await browserExpect(control).toBeFocused();
    await browserExpect(outcomes).toContainText("second.example.invalid");
    await browserExpect(
      outcomes.getByRole("link", { name: "Open records for second.example.invalid", exact: true }),
    ).toHaveAttribute("href", "/domains/second.example.invalid");

    expect(posts).toEqual([
      { domain: "first.example.invalid", ingestMode: "per-zone" },
      { domain: "duplicate.example.invalid", ingestMode: "per-zone" },
      { domain: "second.example.invalid", ingestMode: "per-zone" },
    ]);
  } finally {
    await page.close();
  }
}, 30000);

it("adds a bounded list of domains sequentially and reports per-domain outcomes", async () => {
  const { page, posts } = await fixturePage({
    create: {
      path: "/api/v1/domains",
      reply: (_count, payload) =>
        payload.domain === "taken.example.invalid"
          ? invalid({ domain: fieldMessage })
          : createdDomainDetail(payload.domain, payload.ingestMode),
    },
    get: (path) => {
      if (path === "/api/v1/domains/alpha.example.invalid") {
        const detail = createdDomainDetail("alpha.example.invalid", "central").json.data.domain;
        return { json: { apiVersion: "v1", status: "ok", data: { domain: detail } } };
      }
      if (path === "/api/v1/mta-sts/preview?policyDomain=alpha.example.invalid") {
        return { status: 404, json: { status: "error" } };
      }
      if (path.startsWith("/api/v1/domains/alpha.example.invalid/mta-sts")) {
        return {
          json: {
            apiVersion: "v1",
            status: "ok",
            data: { domain: "alpha.example.invalid", state: "absent" },
          },
        };
      }
      if (path === "/api/v1/setup-journey?policyDomain=alpha.example.invalid") {
        return { status: 404, json: { status: "error" } };
      }
      if (path.startsWith("/api/v1/assessments")) {
        return { json: { apiVersion: "v1", status: "ok", data: { assessments: [] } } };
      }
      return undefined;
    },
  });
  try {
    await page.goto(`${origin}/domains/new`);
    const multipleToggle = page.getByRole("button", { name: "Multiple domains", exact: true });
    await browserExpect(multipleToggle).toBeVisible();
    await multipleToggle.click();
    await browserExpect(multipleToggle).toHaveAttribute("aria-pressed", "true");

    const batchInput = page.getByRole("textbox", { name: "Monitored domains", exact: true });
    const submitBatch = page.getByRole("button", { name: "Add domains", exact: true });

    const overLimit = Array.from({ length: 26 }, (_, index) => `d${index}.example.invalid`).join(
      "\n",
    );
    await batchInput.fill(overLimit);
    await submitBatch.click();
    await browserExpect(batchInput).toHaveAttribute("aria-invalid", "true");
    await browserExpect(batchInput).toBeFocused();
    await browserExpect(batchInput).toHaveAccessibleDescription(/at most 25 domains/u);
    expect(posts).toHaveLength(0);

    await batchInput.fill(
      "https://alpha.example.invalid/login, taken.example.invalid\nalpha.example.invalid\nbeta.example.invalid",
    );
    await submitBatch.click();

    const outcomes = page.getByRole("region", { name: "Domain outcomes", exact: true });
    await browserExpect(outcomes).toContainText("2 added, 1 not added");
    await browserExpect(outcomes).toContainText("alpha.example.invalid");
    await browserExpect(outcomes).toContainText("taken.example.invalid");
    await browserExpect(outcomes).toContainText(fieldMessage);
    await browserExpect(outcomes).toContainText("beta.example.invalid");
    await browserExpect(batchInput).toHaveValue("taken.example.invalid");

    expect(posts).toEqual([
      { domain: "alpha.example.invalid", ingestMode: "central" },
      { domain: "taken.example.invalid", ingestMode: "central" },
      { domain: "beta.example.invalid", ingestMode: "central" },
    ]);

    const alphaLink = outcomes.getByRole("link", {
      name: "Open records for alpha.example.invalid",
      exact: true,
    });
    await browserExpect(alphaLink).toHaveAttribute("href", "/domains/alpha.example.invalid");
    await browserExpect(
      outcomes.getByRole("link", { name: "Open records for taken.example.invalid", exact: true }),
    ).toHaveCount(0);

    await alphaLink.click();
    await browserExpect(
      page.getByRole("heading", { name: "DNS records for alpha.example.invalid", exact: true }),
    ).toBeVisible();
  } finally {
    await page.close();
  }
}, 30000);
