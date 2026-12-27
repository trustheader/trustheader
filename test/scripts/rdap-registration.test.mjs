import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const script = path.resolve("scripts/verify/rdap-registration.mjs");
const keys = ["event", "responseClass", "targetType", "httpStatus", "registrableTld", "lookupKind"];
function fixture() {
  const now = Date.now();
  const manifest = {
    version: 1,
    stack: "robknight",
    datasourceUid: "grafanacloud-logs",
    mapping: Object.fromEntries(keys.map((key) => [key, ["payload", key]])),
    serviceLabel: "service_name",
    serviceValue: "synthetic-processor",
    start: new Date(now - 60_000).toISOString(),
    end: new Date(now - 1000).toISOString(),
    rootMetadata: {
      sourceSHA: "a".repeat(40),
      deploymentIdentity: "synthetic-release.1",
      verified: true,
    },
  };
  const event = {
    event: "rdap-lookup",
    responseClass: "success",
    targetType: "registrable-apex",
    httpStatus: 200,
    registrableTld: "io",
    lookupKind: "registration",
  };
  const response = {
    status: "success",
    data: {
      resultType: "streams",
      result: [
        {
          stream: { service_name: manifest.serviceValue },
          values: [
            [
              (BigInt(now - 10_000) * 1_000_000n).toString(),
              JSON.stringify({ payload: JSON.stringify(event) }),
            ],
          ],
        },
      ],
    },
  };
  return { manifest, event, response };
}

const PRIVATE_ENV = {
  RDAP_VERIFY_GRAFANA_ORIGIN: "https://grafana.example.test",
  RDAP_VERIFY_TOKEN_FILE: "/synthetic/private/token",
};

async function cli(
  { manifest, event, response },
  mode = "normal",
  argsMode = "argument",
  privateEnv = PRIVATE_ENV,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "rdap-registration-cli-"));
  const manifestPath = path.join(directory, "private-manifest.json");
  const preloadPath = path.join(directory, "fake-upstream.mjs");
  if (event)
    response.data.result[0].values[0][1] = JSON.stringify({
      payload: JSON.stringify(event),
    });
  try {
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(
      preloadPath,
      `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const openFile = fs.open;
      const read = fs.readFile;
      const stat = fs.stat;
      const tokenPath = process.env.RDAP_VERIFY_TOKEN_FILE;
      fs.open = async (file, ...rest) =>
        file === tokenPath
          ? {
              stat: async () => ({ size: 15 }),
              readFile: async () => Buffer.from("synthetic-token"),
              close: async () => {},
            }
          : openFile(file, ...rest);
      fs.readFile = async (file, ...rest) => file === tokenPath ? Buffer.from("synthetic-token") : read(file, ...rest);
      fs.stat = async (file, ...rest) => file === tokenPath ? { size: 15 } : stat(file, ...rest);
      syncBuiltinESMExports();
      globalThis.fetch = async (input, options) => {
        const url = new URL(input);
        if (url.origin !== "https://grafana.example.test" || url.pathname !== "/api/datasources/proxy/uid/grafanacloud-logs/loki/api/v1/query_range" || options.method !== "GET" || options.redirect !== "error" || options.headers.authorization !== "Bearer synthetic-token" || url.searchParams.get("limit") !== "1000" || url.searchParams.get("direction") !== "forward" || url.searchParams.get("query") !== '{service_name="synthetic-processor"} |= "rdap-lookup"' || !options.signal) throw new Error("unsafe query");
        const mode = process.env.FAKE_MODE;
        if (mode === "auth") return new Response("private-provider-body", { status: 401 });
        if (mode === "rate-limit") return new Response("private-provider-body", { status: 429 });
        if (mode === "oversized") return new Response("x".repeat(2097153));
        if (mode === "malformed") return new Response("private-provider-body");
        const response = JSON.parse(process.env.FAKE_RESPONSE);
        if (mode === "truncated") response.data.result[0].values = Array.from({ length: 1000 }, () => response.data.result[0].values[0]);
        return new Response(JSON.stringify(response));
      };
    `,
    );
    const args = [
      "--import",
      preloadPath,
      script,
      ...(argsMode === "argument" ? ["--manifest", manifestPath] : []),
    ];
    try {
      const result = await execFileAsync(process.execPath, args, {
        timeout: 20_000,
        maxBuffer: 8192,
        env: {
          PATH: process.env.PATH,
          FAKE_MODE: mode,
          FAKE_RESPONSE: JSON.stringify(response),
          ...privateEnv,
          ...(argsMode === "env" ? { RDAP_REGISTRATION_MANIFEST: manifestPath } : {}),
        },
      });
      return { ...result, exit: 0 };
    } catch (error) {
      if (typeof error.code !== "number") throw error;
      return { stdout: error.stdout, stderr: error.stderr, exit: error.code };
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
function failed(result) {
  expect(result).toMatchObject({
    exit: 1,
    stdout: "",
    stderr: "RDAP verification failed closed\n",
  });
}

describe("RDAP verifier public CLI with process-edge fake upstream", () => {
  it("rejects empty observations rather than treating zero events as success", async () => {
    const value = fixture();
    value.event = null;
    value.response.data.result = [];
    failed(await cli(value));
  });
  it.each([
    [200, "success"],
    [400, "permanent"],
    [404, "not-found"],
    [429, "transient"],
    [503, "transient"],
  ])(
    "accepts actual fresh io registration HTTP %i classified as %s",
    async (httpStatus, responseClass) => {
      const value = fixture();
      Object.assign(value.event, { httpStatus, responseClass });
      const result = await cli(value);
      expect(result.exit).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "ok",
        observed: 1,
        ioRegistrationHttp: 1,
        httpStatuses: { [httpStatus]: 1 },
        classes: { [responseClass]: 1 },
      });
      expect(result.stdout).not.toMatch(
        /synthetic-processor|synthetic-token|sourceSHA|deploymentIdentity|https:|payload/u,
      );
    },
  );
  it("accepts the explicit private manifest environment path", async () => {
    expect((await cli(fixture(), "normal", "env")).exit).toBe(0);
  });
  it.each([
    [{ RDAP_VERIFY_TOKEN_FILE: PRIVATE_ENV.RDAP_VERIFY_TOKEN_FILE }],
    [{ RDAP_VERIFY_GRAFANA_ORIGIN: PRIVATE_ENV.RDAP_VERIFY_GRAFANA_ORIGIN }],
    [{ ...PRIVATE_ENV, RDAP_VERIFY_GRAFANA_ORIGIN: "http://grafana.example.test" }],
    [{ ...PRIVATE_ENV, RDAP_VERIFY_GRAFANA_ORIGIN: "https://grafana.example.test/api" }],
    [{ ...PRIVATE_ENV, RDAP_VERIFY_TOKEN_FILE: "relative/token" }],
  ])(
    "fails closed on missing or malformed private origin and token configuration %#",
    async (env) => {
      failed(await cli(fixture(), "normal", "argument", env));
    },
  );
  it.each([
    { httpStatus: 200, responseClass: "unavailable" },
    { httpStatus: 400, responseClass: "transient" },
    { httpStatus: 404, responseClass: "success" },
    { httpStatus: 503, responseClass: "permanent" },
    { httpStatus: null, lookupKind: "cache" },
    { lookupKind: "bootstrap" },
    { registrableTld: "invalid" },
    { targetType: "monitored-domain" },
    { targetType: "unknown" },
    { registrableTld: "private.example.invalid" },
    { responseClass: "unknown" },
    { lookupKind: "unknown" },
    { httpStatus: "200" },
  ])("rejects nonqualifying or inconsistent observations %j", async (change) => {
    const value = fixture();
    Object.assign(value.event, change);
    failed(await cli(value));
  });
  it.each(["auth", "rate-limit", "oversized", "malformed", "truncated"])(
    "fails closed on upstream %s without echoing provider contents",
    async (mode) => {
      failed(await cli(fixture(), mode));
    },
  );
  it.each([
    "stale",
    "future",
    "wide",
    "unverified",
    "unknown-version",
    "unknown-mapping",
    "missing-mapping",
    "wrong-service",
    "out-of-window",
  ])("fails closed on manifest or evidence %s", async (mode) => {
    const value = fixture();
    if (mode === "stale") value.manifest.start = new Date(Date.now() - 49 * 3600_000).toISOString();
    if (mode === "future") value.manifest.end = new Date(Date.now() + 3600_000).toISOString();
    if (mode === "wide")
      value.manifest.end = new Date(Date.parse(value.manifest.start) + 49 * 3600_000).toISOString();
    if (mode === "unverified") value.manifest.rootMetadata.verified = false;
    if (mode === "unknown-version") value.manifest.version = 2;
    if (mode === "unknown-mapping") value.manifest.mapping.privateField = ["privateField"];
    if (mode === "missing-mapping") delete value.manifest.mapping.lookupKind;
    if (mode === "wrong-service")
      value.response.data.result[0].stream.service_name = "other-service";
    if (mode === "out-of-window")
      value.response.data.result[0].values[0][0] = (
        BigInt(Date.parse(value.manifest.start) - 1000) * 1_000_000n
      ).toString();
    failed(await cli(value));
  });
});
