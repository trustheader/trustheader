import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const domain = "example.invalid";
const pages = [
  ["diagnostics", {}],
  ["domain-bimi", { domain }],
  ["domain-dependencies", { domain }],
  ["domain-dkim-keys", { domain }],
  ["domain-lockdown", { domain, search: "" }],
  ["domain-lookalikes", { domain }],
  ["domain-probe", { domain }],
  ["domain-spf-activity", { domain }],
  ["domain-tls-policy", { domain }],
  ["inbound", {}],
  ["inbound-capture", {}],
  ["inbound-correspondent", { domain }],
  ["inbound-setup", {}],
  ["inbound-signals", {}],
  ["overview", {}],
  ["registration", {}],
  ["relay", {}],
  ["retention", {}],
  ["rollout", { search: "" }],
  ["search", { search: "?q=needle" }],
  ["usage", {}],
];

let browser;
let script;

beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { flushSync } from "react-dom";
        import { createRoot } from "react-dom/client";
        import { useLoad } from "./src/client/surface-shared.jsx";
        ${pages.map(([name], index) => `import Page${index} from "./src/client/${name}.jsx";`).join("\n")}
        const pages = {${pages.map(([name], index) => `"${name}": Page${index}`).join(",")}};
        const root = createRoot(document.getElementById("root"));
        function Probe({ load, name }) {
          window.state = useLoad(load);
          window.seen.push([name, window.state.status, window.state.data ?? window.state.detail]);
          return null;
        }
        window.seen = [];
        window.reads = [];
        window.loader = (name) => (signal) => new Promise((resolve, reject) => {
          window.reads.push({ name, signal, resolve, reject });
        });
        window.mountPage = (name, props) => root.render(createElement(pages[name], props));
        window.mountLoad = (name, load) => flushSync(() => root.render(createElement(Probe, { load, name })));
        window.unmount = () => root.unmount();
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

async function withPage(run) {
  const page = await browser.newPage();
  try {
    await page.route("http://fixture.invalid/**", (route) =>
      route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
    );
    await page.goto("http://fixture.invalid/");
    await page.addScriptTag({ content: script });
    await run(page);
  } finally {
    await page.close();
  }
}

describe("useLoad", () => {
  it(
    "shows loading, then the failure, and reads again on retry",
    () =>
      withPage(async (page) => {
        const result = await page.evaluate(async () => {
          const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
          window.mountLoad("a", window.loader("a"));
          await settle();
          window.reads[0].reject(new Error("Read failed."));
          await settle();
          window.state.retry();
          await settle();
          window.reads[1].resolve("answer");
          await settle();
          return { seen: window.seen, reads: window.reads.length };
        });
        expect(result.reads).toBe(2);
        expect(result.seen).toEqual([
          ["a", "loading", undefined],
          ["a", "error", "Read failed."],
          ["a", "loading", undefined],
          ["a", "ready", "answer"],
        ]);
      }),
    30000,
  );

  it(
    "aborts a replaced read and never shows its data under the new one",
    () =>
      withPage(async (page) => {
        const result = await page.evaluate(async () => {
          const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
          window.mountLoad("a", window.loader("a"));
          await settle();
          window.reads[0].resolve("a data");
          await settle();
          const { setData } = window.state;
          window.mountLoad("b", window.loader("b"));
          setData("late write for a");
          await settle();
          window.mountLoad("c", window.loader("c"));
          await settle();
          window.reads[2].resolve("c data");
          window.reads[1].resolve("b data");
          await settle();
          setData("late write for a");
          await settle();
          return { seen: window.seen, aborted: window.reads.map((read) => read.signal.aborted) };
        });
        expect(result.aborted).toEqual([true, true, false]);
        expect(result.seen.filter(([name]) => name === "b").map((entry) => entry[1])).not.toContain(
          "ready",
        );
        expect(new Set(result.seen.filter(([name]) => name === "c").map(String))).toEqual(
          new Set(["c,loading,", "c,ready,c data"]),
        );
      }),
    30000,
  );

  it(
    "shows data a write returned without another read",
    () =>
      withPage(async (page) => {
        const result = await page.evaluate(async () => {
          const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
          window.mountLoad("a", window.loader("a"));
          await settle();
          window.reads[0].resolve("read");
          await settle();
          window.state.setData("written");
          await settle();
          return { last: window.seen.at(-1), reads: window.reads.length };
        });
        expect(result).toEqual({ last: ["a", "ready", "written"], reads: 1 });
      }),
    30000,
  );

  it(
    "reads nothing and stays idle without a load",
    () =>
      withPage(async (page) => {
        const seen = await page.evaluate(() => {
          window.mountLoad("none", null);
          return window.seen;
        });
        expect(seen).toEqual([["none", "idle", undefined]]);
      }),
    30000,
  );
});

describe("console page reads", () => {
  it.each(pages)(
    "%s cancels its reads when it closes",
    (name, props) =>
      withPage(async (page) => {
        const signals = await page.evaluate(
          async ([pageName, pageProps]) => {
            const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
            const calls = [];
            window.fetch = (_url, init) => {
              calls.push(init?.signal);
              return new Promise(() => {});
            };
            window.mountPage(pageName, pageProps);
            await settle();
            window.unmount();
            await settle();
            return calls.map((signal) => signal?.aborted ?? "no signal");
          },
          [name, props],
        );
        expect(signals.length).toBeGreaterThan(0);
        expect(new Set(signals)).toEqual(new Set([true]));
      }),
    30000,
  );

  it.each(pages)(
    "%s reports a failed read and reads again on Try again",
    (name, props) =>
      withPage(async (page) => {
        await page.evaluate(
          ([pageName, pageProps]) => {
            window.calls = 0;
            window.fetch = async () => {
              window.calls += 1;
              return new Response("not json", { status: 503 });
            };
            window.mountPage(pageName, pageProps);
          },
          [name, props],
        );
        const retry = page.getByRole("button", { name: /^Try again/u }).first();
        await retry.waitFor();
        expect(await page.getByRole("alert").count()).toBeGreaterThan(0);
        const before = await page.evaluate(() => window.calls);
        await retry.click();
        await page.waitForFunction((count) => window.calls > count, before);
        await retry.waitFor();
      }),
    30000,
  );

  it(
    "domain-probe drops a late answer for the previous domain",
    () =>
      withPage(async (page) => {
        await page.evaluate(async () => {
          const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
          const answers = {};
          window.fetch = (url) =>
            new Promise((resolve) => {
              answers[url.includes("old") ? "old" : "new"] = resolve;
            });
          const body = (receivedAt) =>
            Response.json({
              status: "ok",
              data: { address: null, results: [{ receivedAt, explanations: [receivedAt] }] },
            });
          window.mountPage("domain-probe", { domain: "old.example.invalid" });
          await settle();
          window.mountPage("domain-probe", { domain: "new.example.invalid" });
          await settle();
          answers.new(body("2026-08-24T00:00:00.000Z"));
          await settle();
          answers.old(body("2025-01-01T00:00:00.000Z"));
          await settle();
        });
        const text = await page.locator("#root").innerText();
        expect(text).toContain("2026-08-24T00:00:00.000Z");
        expect(text).not.toContain("2025-01-01T00:00:00.000Z");
      }),
    30000,
  );
});
