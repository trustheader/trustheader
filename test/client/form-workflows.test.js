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

async function fixturePage({ width = 1450, domains = [{ domain: domainName }], create } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  const posts = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const method = request.method();
    if (method === "GET") {
      if (url.pathname === "/api/v1/instance") return success({ demoMode: false });
      if (url.pathname === "/api/v1/domains") return success({ domains });
      if (url.pathname === "/api/v1/relay") return success({ credentials: [] });
      if (url.pathname === "/api/v1/scheduled-exports") return success({ schedules: [] });
      return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
    }
    if (method !== "POST" || create?.path !== url.pathname) return route.abort();
    posts.push(request.postDataJSON());
    return route.fulfill(create.reply(posts.length));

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
