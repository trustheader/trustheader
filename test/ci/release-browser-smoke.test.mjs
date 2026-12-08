import { execFile } from "node:child_process";
import { createServer } from "node:http";
import process from "node:process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const clientId = "synthetic-browser-id";
const clientSecret = "synthetic-browser-secret";
const mount = `
  document.querySelector('#root').innerHTML =
    '<nav aria-label="Primary navigation">Overview</nav><main id="main-content">Ready</main>';
`;
const sourceNotice =
  "GNU Affero General Public License, version 3. The complete corresponding source for the version running here is available from the operator of this instance.";

async function loopback(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function withApp(variant, run) {
  const requests = [];
  const target = [];
  const otherOrigin = await loopback((request, response) => {
    target.push(request.method);
    response.writeHead(200).end();
  });
  try {
    const app = await loopback((request, response) => {
      const authenticated =
        request.headers["cf-access-client-id"] === clientId &&
        request.headers["cf-access-client-secret"] === clientSecret;
      requests.push({ method: request.method, path: request.url, authenticated });
      if (!authenticated) {
        response.writeHead(403).end();
      } else if (request.url === "/" && variant === "redirect") {
        response.writeHead(302, { location: `${otherOrigin.origin}/` }).end();
      } else if (request.url === "/") {
        response
          .writeHead(200, { "content-type": "text/html" })
          .end('<div id="root"></div><script src="/assets/app.js"></script>');
      } else if (request.url === "/assets/app.js") {
        let script = mount;
        if (variant === "shell-only") script = "";
        if (variant === "write") {
          script = `fetch('/api/v1/overview', { method: 'POST' }).catch(() => {}).finally(async () => {
            await fetch('/assets/after-attempt.js');
            ${mount}
          });`;
        }
        if (variant === "good") {
          script = `fetch('/api/v1/overview').catch(() => {}).finally(() => { ${mount} });`;
        }
        response.writeHead(200, { "content-type": "text/javascript" }).end(script);
      } else if (request.url === "/source") {
        response
          .writeHead(200, { "content-type": "text/plain" })
          .end(variant === "missing-source" ? "Source notice unavailable" : sourceNotice);
      } else {
        response.writeHead(200).end();
      }
    });
    try {
      const env = {
        ...process.env,
        E2E_BASE_URL: app.origin,
        E2E_ALLOWED_ORIGIN: app.origin,
        CF_ACCESS_CLIENT_ID: clientId,
        CF_ACCESS_CLIENT_SECRET: clientSecret,
      };
      await run(env, requests, target);
    } finally {
      app.close();
    }
  } finally {
    otherOrigin.close();
  }
}

function releaseSmoke(env) {
  return exec(process.execPath, ["scripts/ci/run-release-browser-smoke.mjs"], {
    env,
    timeout: 60_000,
  });
}

describe("read-only release Chromium smoke", () => {
  it("requires both production specs and does not send the browser's API read", async () => {
    await withApp("good", async (env, requests) => {
      const { stdout, stderr } = await releaseSmoke(env);
      expect(stdout).toBe(
        "Release browser smoke passed: root-ready.\nRelease browser smoke passed: source-offer.\n",
      );
      expect(stderr).toBe("");
      expect(requests).toEqual(
        ["/", "/assets/app.js", "/source"].map((path) => ({
          method: "GET",
          path,
          authenticated: true,
        })),
      );
    });
  }, 65_000);

  it.each([
    ["shell-only", "root-ready"],
    ["missing-source", "source-offer"],
    ["write", "root-ready"],
    ["redirect", "root-ready"],
  ])(
    "fails closed for %s without serving a write or redirect target",
    async (variant, surface) => {
      await withApp(variant, async (env, requests, target) => {
        await expect(releaseSmoke(env)).rejects.toMatchObject({
          code: 1,
          stderr: `Release browser smoke failed: ${surface}.\n`,
        });
        expect(requests).toContainEqual({ method: "GET", path: "/", authenticated: true });
        if (variant !== "redirect") {
          expect(requests).toContainEqual({
            method: "GET",
            path: "/assets/app.js",
            authenticated: true,
          });
        }
        if (variant === "write") {
          expect(requests).toContainEqual({
            method: "GET",
            path: "/assets/after-attempt.js",
            authenticated: true,
          });
        }
        expect(requests.every(({ method }) => method === "GET")).toBe(true);
        expect(target).toEqual([]);
      });
    },
    65_000,
  );
});
