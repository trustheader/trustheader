import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";

let browser;
let script;
beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `import React from 'react';
        import {createRoot} from 'react-dom/client';
        import Shell from './src/client/app-shell.jsx';
        const root = createRoot(document.getElementById('root'));
        window.mount = (pathname = location.pathname, search = location.search) => root.render(React.createElement(Shell, {pathname, search}));
        window.mount();`,
      resolveDir: process.cwd(),
      loader: "jsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
}, 30000);
afterAll(async () => {
  await browser?.close();
});

it("focuses on actual header navigation and retains immediate typing and drafts across renders/routes", async () => {
  const page = await browser.newPage();
  await page.route("http://fixture.invalid/**", (route) => {
    if (new URL(route.request().url()).pathname.startsWith("/api/"))
      return route.fulfill({
        status: 503,
        json: { status: "error", error: { message: "Fixture unavailable" } },
      });
    return route.fulfill({
      contentType: "text/html",
      body: `<div id="root"></div><script>${script}</script>`,
    });
  });
  try {
    await page.goto("http://fixture.invalid/sources");
    await page.locator(".search-trigger").click();
    await page.locator("#global-search-query").waitFor();
    expect(
      await page
        .locator("#global-search-query")
        .evaluate((input) => input === document.activeElement),
    ).toBe(true);
    await page.keyboard.type("immediate needle");
    expect(await page.locator("#global-search-query").inputValue()).toBe("immediate needle");
    await page.evaluate(() => window.mount());
    expect(await page.locator("#global-search-query").inputValue()).toBe("immediate needle");
    await page.locator(".breadcrumb a").click();
    await page.locator(".search-trigger").click();
    await page.locator("#global-search-query").waitFor();
    expect(await page.locator("#global-search-query").inputValue()).toBe("immediate needle");
    await page.evaluate(() => window.mount("/search", "?q=route-query"));
    await page.waitForFunction(
      () => document.querySelector("#global-search-query")?.value === "route-query",
    );
    await page.getByText("Search is unavailable", { exact: true }).waitFor();
    expect(await page.locator("#global-search-query").inputValue()).toBe("route-query");
    expect(await page.locator(".breadcrumb").innerText()).toContain("Search");
    expect(await page.locator("body").innerText()).not.toContain("No results for");
  } finally {
    await page.close();
  }
}, 30000);

it("updates the browser title on console navigation and Back", async () => {
  const page = await browser.newPage();
  try {
    await page.route("http://fixture.invalid/**", (route) => {
      if (new URL(route.request().url()).pathname.startsWith("/api/")) {
        return route.fulfill({ status: 503, json: { status: "error" } });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<div id="root"></div><script>${script}</script>`,
      });
    });
    await page.goto("http://fixture.invalid/domains/example.invalid/probe");
    await page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByText("Authentication probe")
      .waitFor();
    expect(await page.title()).toBe("Authentication probe: example.invalid | TrustHeader");
    await page.getByRole("link", { name: "Search", exact: true }).click();
    await page.locator("#global-search-query").waitFor();
    expect(await page.title()).toBe("Search | TrustHeader");
    await page.goBack();
    await page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByText("Authentication probe")
      .waitFor();
    expect(await page.title()).toBe("Authentication probe: example.invalid | TrustHeader");
  } finally {
    await page.close();
  }
}, 30000);

it("labels the search breadcrumb on the mounted route", async () => {
  const page = await browser.newPage();
  try {
    await page.route("http://fixture.invalid/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div id="root"></div><script>${script}</script>`,
      }),
    );
    await page.goto("http://fixture.invalid/search");
    await page.locator("#global-search-query").waitFor();
    expect(await page.locator(".breadcrumb").innerText()).toContain("Search");
  } finally {
    await page.close();
  }
}, 30000);
