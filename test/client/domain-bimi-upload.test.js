import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

const domain = "example.invalid";
let browser;
let script;

beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import Page from "./src/client/domain-bimi.jsx";
        createRoot(document.getElementById("root")).render(createElement(Page, { domain: "${domain}" }));
      `,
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
}, 60000);

afterAll(async () => {
  await browser?.close();
});

it("still says the logo was uploaded once the page has read the new state", async () => {
  const page = await browser.newPage();
  let logoUploaded = false;
  try {
    await page.route("http://fixture.invalid/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      }
      if (path.endsWith("/hosted-bimi/logo")) {
        logoUploaded = true;
        return route.fulfill({ json: { status: "ok", data: {} } });
      }
      if (path.endsWith("/hosted-bimi")) {
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              domain,
              logoUploaded,
              certificateUploaded: false,
              ready: false,
              record: null,
              publishing: "Publish the record in your DNS zone.",
            },
          },
        });
      }
      return route.fulfill({ status: 503, json: { status: "error" } });
    });
    await page.goto("http://fixture.invalid/");
    await page.addScriptTag({ content: script });
    await page.getByLabel("SVG Tiny P/S logo").setInputFiles({
      name: "logo.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from("<svg/>"),
    });
    await page.getByText("Validated logo stored.", { exact: true }).waitFor();
    expect(await page.locator("#root").innerText()).toContain("Logo uploaded and validated.");
  } finally {
    await page.close();
  }
}, 30000);
