import { test as base } from "@playwright/test";
import process from "node:process";

import { installAccessHeaders } from "./app-ready.mjs";
import { readHarnessEnvironment } from "./harness-environment.mjs";

/** @typedef {{ releaseReadOnly: boolean, smokePage: import('@playwright/test').Page }} SmokeFixtures */

export const test = base.extend(
  /** @type {import('@playwright/test').Fixtures<SmokeFixtures, {}, import('@playwright/test').PlaywrightTestArgs & import('@playwright/test').PlaywrightTestOptions, import('@playwright/test').PlaywrightWorkerArgs & import('@playwright/test').PlaywrightWorkerOptions>} */ ({
    releaseReadOnly: [false, { option: true }],
    smokePage: async ({ page, releaseReadOnly }, use) => {
      if (!releaseReadOnly) {
        await installAccessHeaders(page);
        await use(page);
        return;
      }
      const assertReadOnly = await installReleaseRoutes(page.context());
      try {
        await use(page);
      } finally {
        // Keep intercepting through page teardown; a late beacon must also fail the gate.
        await page.context().close();
        assertReadOnly();
      }
    },
  }),
);

/** @param {import('@playwright/test').BrowserContext} context */
async function installReleaseRoutes(context) {
  const { baseURL, accessHeaders } = readHarnessEnvironment();
  const base = new URL(baseURL);
  if (
    base.href !== `${base.origin}/` ||
    ![base.origin, base.href].includes(process.env.E2E_ALLOWED_ORIGIN ?? "")
  ) {
    throw new Error("Release browser smoke requires the resolved app origin.");
  }

  // This state lives until the guarded context has shut down, independently of test assertions.
  let denial = "";
  await context.routeWebSocket("**/*", (socket) => {
    denial ||= "Release browser smoke blocked a WebSocket.";
    return socket.close();
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET") {
      denial ||= "Release browser smoke blocked a non-GET request.";
      await route.abort();
      return;
    }
    // An API GET allocates a durable rate-limit admission. The existing release
    // reachability step proves the live API separately; the browser proves rendering.
    if (url.origin === base.origin && url.pathname === "/api/v1/overview" && !url.search) {
      await route.abort();
      return;
    }
    if (
      url.origin !== base.origin ||
      url.username ||
      url.password ||
      url.search ||
      !(
        url.pathname === "/" ||
        url.pathname === "/source" ||
        /^\/assets\/[\w.-]+$/u.test(url.pathname)
      )
    ) {
      denial ||= "Release browser smoke blocked a request outside the read allowlist.";
      await route.abort();
      return;
    }

    try {
      // Auth is applied in Node, never in the browser. Never follow a redirect,
      // forward browser-supplied headers, or pass Access response headers back.
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "CF-Access-Client-Id": accessHeaders["CF-Access-Client-Id"],
          "CF-Access-Client-Secret": accessHeaders["CF-Access-Client-Secret"],
          "Cache-Control": "no-cache",
        },
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        denial ||= "Release browser smoke received a non-200 response.";
        await route.abort();
        return;
      }
      const headers = Object.fromEntries(
        ["content-type", "content-security-policy", "x-content-type-options", "referrer-policy"]
          .map((name) => [name, response.headers.get(name) ?? ""])
          .filter(([, value]) => value !== ""),
      );
      await route.fulfill({ headers, body: Buffer.from(await response.arrayBuffer()) });
    } catch {
      denial ||= "Release browser smoke could not serve an allowed read.";
      await route.abort().catch(() => {});
    }
  });
  return () => {
    if (denial) throw new Error(denial);
  };
}
