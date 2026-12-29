import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const domain = "example.invalid";
// Name, props, and where the page is not the default export of a file of that name, what to import.
// Alerts retries have their own browser coverage. The shell's only read with a retry of its own
// says "Retry", rather than "Try again".
const ownedDomains = { status: "ready", data: { domains: [{ domain }] } };
const pages = [
  ["alerts", {}, { retry: false }],
  ["app-shell", { pathname: `/domains/${domain}/exit` }, { retry: false }],
  [
    "assessments",
    { search: `?policyDomain=${domain}`, domains: ownedDomains },
    { file: "assessment-surface", component: "AssessmentSurfacePage" },
  ],
  ["audit", {}],
  ["compliance", {}],
  ["diagnostics", {}],
  ["domain-bimi", { domain }],
  ["domain-dependencies", { domain }],
  ["domain-dkim-keys", { domain }],
  ["domain-hosted-spf", { domain }],
  ["domain-list", { pathname: "/domains" }, { file: "domain-management" }],
  ["domain-detail", { pathname: `/domains/${domain}` }, { file: "domain-management" }],
  ["domain-lockdown", { domain, search: "" }],
  ["domain-lookalikes", { domain }],
  ["domain-probe", { domain }],
  ["domain-spf-activity", { domain }],
  ["domain-tls-policy", { domain }],
  ["incidents", {}],
  ["inbound", {}],
  ["inbound-capture", {}],
  ["inbound-correspondent", { domain }],
  ["inbound-setup", {}],
  ["inbound-signals", {}],
  ["overview", {}],
  ["registration", {}],
  ["relay", {}],
  ["retention", {}],
  ["roles", {}],
  ["rollout", { search: "" }],
  ["scheduled-exports", {}],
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
        ${pages.map(([name, , { file = name, component = "default" } = {}], index) => `import { ${component} as Page${index} } from "./src/client/${file}.jsx";`).join("\n")}
        import { FailureReportControls } from "./src/client/reports.jsx";
        const pages = {FailureReportControls, ${pages.map(([name], index) => `"${name}": Page${index}`).join(",")}};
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
            for (let wait = 0; calls.length === 0 && wait < 200; wait += 1) await settle();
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

  it.each(pages.filter(([, , { retry = true } = {}]) => retry))(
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

  it(
    "audit keeps an older page out of a newer filter, and the rows when an older page fails",
    () =>
      withPage(async (page) => {
        await page.evaluate(() => {
          window.answers = [];
          window.fetch = (url) =>
            new Promise((resolve, reject) => {
              window.answers.push({
                url,
                reject,
                resolve: (ids, nextCursor) =>
                  resolve(
                    Response.json({
                      status: "ok",
                      data: {
                        events: ids.map((id) => ({
                          id,
                          actor: `actor-${id}`,
                          method: "PATCH",
                          routePath: "/api/v1/domains/:domain",
                          pathParams: {},
                          outcome: 200,
                          at: "2026-08-24T22:00:00.000Z",
                        })),
                        nextCursor,
                      },
                    }),
                  ),
              });
            });
          window.mountPage("audit", {});
        });
        const read = async (count) => {
          await page.waitForFunction((expected) => window.answers.length === expected, count);
          return page.evaluate((index) => window.answers[index].url, count - 1);
        };
        const answer = (index, ids, nextCursor) =>
          page.evaluate(
            (args) => window.answers[args[0]].resolve(args[1], args[2]),
            [index, ids, nextCursor],
          );
        const older = page.getByRole("button", { name: "Load older events" });

        await read(1);
        await answer(0, [51], 51);
        await older.click();
        expect(await read(2)).toContain("cursor=51");
        await page.getByLabel("Actor identity key").fill("second");
        await page.getByLabel("Actor identity key").press("Enter");
        expect(await read(3)).toContain("actor=second");
        await answer(2, [3], 3);
        await page.getByText("actor-3").waitFor();
        await answer(1, [50], null);
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
        expect(await page.getByText("actor-50").count()).toBe(0);

        await older.click();
        await read(4);
        await page.evaluate(() => window.answers[3].reject(new Error("page unavailable")));
        await page.getByText("page unavailable").waitFor();
        expect(await page.getByText("actor-3").count()).toBe(1);
        await older.click();
        expect(await read(5)).toContain("cursor=3");
        await answer(4, [2], null);
        await page.getByText("actor-2").waitFor();
        expect(await page.getByText("actor-3").count()).toBe(1);
        expect(await page.getByText("page unavailable").count()).toBe(0);

        await page.getByLabel("Actor identity key").fill("third");
        await page.getByLabel("Actor identity key").press("Enter");
        await read(6);
        await page.getByLabel("Actor identity key").fill("fourth");
        await page.getByLabel("Actor identity key").press("Enter");
        await read(7);
        await answer(6, [1], null);
        await page.getByText("actor-1").waitFor();
        await page.evaluate(() => window.answers[5].reject(new Error("obsolete failure")));
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
        expect(await page.getByText("actor-1").count()).toBe(1);
        expect(await page.getByText("obsolete failure").count()).toBe(0);
      }),
    30000,
  );

  it(
    "scheduled-exports drops answers from before a refresh",
    () =>
      withPage(async (page) => {
        await page.evaluate(() => {
          window.answers = [];
          window.fetch = (url) =>
            url === "/api/v1/alerts/channels"
              ? Promise.resolve(Response.json({ status: "ok", data: { channels: [] } }))
              : new Promise((resolve) => {
                  window.answers.push({
                    url,
                    resolve: (data) => resolve(Response.json({ status: "ok", data })),
                  });
                });
          window.schedule = (scheduleId, policyDomain) => ({
            scheduleId,
            tenantId: "tenant-a",
            scope: { kind: "policy-domain", policyDomain },
            cadence: { unit: "day", interval: 1, atUtc: "07:00" },
            anchorAt: "2026-08-20T07:00:00.000Z",
            enabled: true,
            lastCompletedPeriodEnd: null,
            emailChannelId: null,
          });
          window.detail = (schedule, filename) => ({
            schedule,
            runs: [],
            artifacts: [
              {
                artifactId: filename,
                scheduleId: schedule.scheduleId,
                periodKey: "period-1",
                kind: "json",
                filename,
                contentType: "application/json",
                byteLength: 10,
                createdAt: "2026-08-21T07:00:00.000Z",
              },
            ],
          });
          window.mountPage("scheduled-exports", {});
        });
        const read = (count) =>
          page.waitForFunction((expected) => window.answers.length === expected, count);
        await read(1);
        await page.evaluate(() =>
          window.answers[0].resolve({ schedules: [window.schedule("one", "old.example.invalid")] }),
        );
        await read(2);
        await page.getByRole("button", { name: "Refresh" }).click();
        await read(3);
        await page.evaluate(() =>
          window.answers[2].resolve({ schedules: [window.schedule("one", "new.example.invalid")] }),
        );
        await read(4);
        await page.evaluate(() => {
          const schedule = window.schedule("one", "new.example.invalid");
          window.answers[1].resolve(window.detail(schedule, "stale.json"));
        });
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
        expect(await page.getByText("Loading downloads").count()).toBe(1);
        expect(await page.getByText("stale.json").count()).toBe(0);
        await page.evaluate(() => {
          const schedule = window.schedule("one", "new.example.invalid");
          window.answers[3].resolve(window.detail(schedule, "current.json"));
        });
        await page.getByText("current.json").waitFor();
        expect(await page.getByText("new.example.invalid").count()).toBeGreaterThan(0);
        expect(await page.getByText("old.example.invalid").count()).toBe(0);
      }),
    30000,
  );

  it(
    "scheduled-exports keeps the schedule it opened with when a refresh lists another one first",
    () =>
      withPage(async (page) => {
        await page.evaluate(() => {
          const schedule = (scheduleId) => ({
            scheduleId,
            tenantId: "tenant-a",
            scope: { kind: "policy-domain", policyDomain: `${scheduleId}.example.invalid` },
            cadence: { unit: "day", interval: 1, atUtc: "07:00" },
            anchorAt: "2026-08-20T07:00:00.000Z",
            enabled: true,
            lastCompletedPeriodEnd: null,
            emailChannelId: null,
          });
          window.listed = ["middle", "last"];
          window.fetch = async (url) => {
            if (url === "/api/v1/alerts/channels") {
              return Response.json({ status: "ok", data: { channels: [] } });
            }
            const id = url.split("?")[0].split("/api/v1/scheduled-exports/")[1];
            const data =
              id === undefined
                ? { schedules: window.listed.map(schedule) }
                : { schedule: schedule(id), runs: [], artifacts: [] };
            return Response.json({ status: "ok", data });
          };
          window.mountPage("scheduled-exports", {});
        });
        const row = (id) =>
          page.getByRole("button", { name: `${id}.example.invalid`, exact: true });
        const refresh = async (listed, id) => {
          await page.evaluate((ids) => {
            window.listed = ids;
          }, listed);
          await page.getByRole("button", { name: "Refresh" }).click();
          await row(id).waitFor();
        };
        const selected = async (ids) => {
          const pressed = [];
          for (const id of ids)
            if ((await row(id).getAttribute("aria-pressed")) === "true") pressed.push(id);
          return pressed;
        };

        await row("middle").waitFor();
        expect(await selected(["middle", "last"])).toEqual(["middle"]);
        await refresh(["first", "middle", "last"], "first");
        expect(await selected(["first", "middle", "last"])).toEqual(["middle"]);
        // A schedule that is gone gives way to the first one, which then stays selected.
        await refresh(["last"], "last");
        expect(await selected(["last"])).toEqual(["last"]);
        await refresh(["first", "last"], "first");
        expect(await selected(["first", "last"])).toEqual(["last"]);
      }),
    30000,
  );

  it(
    "failure reports stop reading one report when another is opened or the page closes",
    () =>
      withPage(async (page) => {
        await page.evaluate(() => {
          window.calls = [];
          window.fetch = (url, init) => {
            window.calls.push({ url, signal: init?.signal });
            return new Promise(() => {});
          };
          const report = (id) => ({
            id,
            title: `Report ${id}`,
            authFailure: [],
            receivedAt: "2026-08-24T22:00:00.000Z",
          });
          window.mountPage("FailureReportControls", {
            reports: [report(1), report(2)],
            privacy: { retained: "Retained fields only." },
            policyDomain: "example.invalid",
            onDeleted: () => {},
          });
        });
        const open = page.getByRole("button", { name: "Open failure report" });
        const aborted = () =>
          page.evaluate(() => window.calls.map((call) => call.signal?.aborted ?? "no signal"));
        await open.nth(0).click();
        await open.nth(1).click();
        await page.waitForFunction(() => window.calls.length === 2);
        expect(await aborted()).toEqual([true, false]);
        await page.evaluate(() => window.unmount());
        expect(await aborted()).toEqual([true, true]);
      }),
    30000,
  );
});
