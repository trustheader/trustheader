import { execFile } from "node:child_process";
import { X509Certificate, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const script = path.resolve("scripts/verify/graph-header-gate.mjs");
const root = "/synthetic/credentials";
const credsPath = `${root}/graph/creds.json`;
const appId = "00000000-0000-4000-8000-000000000001";
const tenantId = "00000000-0000-4000-8000-000000000002";
const mailbox = "probe@example.invalid";
const privateMarker = "PRIVATE_RESPONSE_DO_NOT_PRINT";
let directory;
let certThumbprint;
let certSha256;

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "graph-header-gate-"));
  await exec(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path.join(directory, "key.pem"),
      "-out",
      path.join(directory, "cert.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=synthetic.example.invalid",
    ],
    { timeout: 15000 },
  );
  const cert = new X509Certificate(await readFile(path.join(directory, "cert.pem")));
  certThumbprint = createHash("sha1").update(cert.raw).digest("hex");
  certSha256 = createHash("sha256").update(cert.raw).digest("hex");
}, 20000);
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

const normal = () => ({
  value: [
    {
      id: privateMarker,
      subject: privateMarker,
      from: { emailAddress: { address: mailbox } },
      internetMessageHeaders: [
        { name: "Authentication-Results", value: `${privateMarker} sender@example.invalid` },
        { name: "Received-SPF", value: privateMarker },
        { name: "ARC-Authentication-Results", value: privateMarker },
        { name: "From", value: mailbox },
        { name: `X-${privateMarker}`, value: privateMarker },
      ],
    },
  ],
  "@odata.nextLink": `https://foreign.example.invalid/${privateMarker}`,
});

// Only filesystem and HTTP process edges are replaced: real script, real RSA certificate assertion,
// no helper-function-only proof and no possible fallback to a live credential or network request.
async function cli({
  response = normal(),
  mode = "normal",
  creds = {},
  env = {},
  args = [],
  roles = ["Mail.ReadBasic.All"],
} = {}) {
  const sandbox = await mkdtemp(path.join(directory, "case-"));
  const preload = path.join(sandbox, "edge.mjs");
  const trace = path.join(sandbox, "trace.json");
  await writeFile(
    path.join(sandbox, "creds.json"),
    JSON.stringify({
      appId,
      tenantId,
      certThumbprint,
      certPath: "graph/cert.pem",
      keyPath: "graph/key.pem",
      ...creds,
    }),
  );
  await writeFile(
    preload,
    `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { X509Certificate, constants, createHash, verify } from "node:crypto";
    const mode = process.env.FAKE_MODE;
    const marker = ${JSON.stringify(privateMarker)};
    const open = fs.open;
    const read = fs.readFile;
    const write = fs.writeFile;
    const files = {
      ${JSON.stringify(credsPath)}: process.env.FAKE_SANDBOX + "/creds.json",
      ${JSON.stringify(`${root}/graph/cert.pem`)}: process.env.FAKE_DIRECTORY + "/cert.pem",
      ${JSON.stringify(`${root}/graph/key.pem`)}: process.env.FAKE_DIRECTORY + "/key.pem",
    };
    fs.realpath = async (file) => {
      if (mode === "fs-error") throw new Error(marker + file);
      if (file === ${JSON.stringify(root)}) return file;
      if (!files[file]) throw new Error(marker + file);
      if (mode === "symlink" && file.endsWith("key.pem")) return "/foreign/" + marker;
      return file;
    };
    fs.open = async (file, flags) => {
      if (!files[file]) throw new Error(marker + file);
      if (mode === "large-file" && file.endsWith("creds.json")) {
        return { stat: async () => ({ isFile: () => true }), read: async (buf) => { buf.fill(120); return { bytesRead: buf.length }; }, close: async () => {} };
      }
      return open(files[file], flags);
    };
    syncBuiltinESMExports();
    let calls = [];
    const trace = async (call) => { calls.push(call); await write(process.env.FAKE_TRACE, JSON.stringify(calls)); };
    const check = (value) => { if (!value) throw new Error(marker + " unsafe request"); };
    const accessToken = Buffer.from('{}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ roles: JSON.parse(process.env.FAKE_ROLES), ...(mode === 'delegated' ? { scp: 'Mail.Read' } : {}) })).toString('base64url') + '.synthetic-signature';
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      check(options.redirect === "error" && options.signal && !options.signal.aborted);
      if (calls.length === 0) {
        check(url.href === ${JSON.stringify(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`)} && options.method === "POST");
        check(options.headers['content-type'] === 'application/x-www-form-urlencoded');
        const form = new URLSearchParams(options.body);
        check(JSON.stringify([...form.keys()].sort()) === JSON.stringify(['client_id','scope','grant_type','client_assertion_type','client_assertion'].sort()));
        check(form.get('client_id') === ${JSON.stringify(appId)} && form.get('scope') === 'https://graph.microsoft.com/.default' && form.get('grant_type') === 'client_credentials');
        check(form.get('client_assertion_type') === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
        const parts = form.get('client_assertion').split('.');
        const head = JSON.parse(Buffer.from(parts[0], 'base64url'));
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
        const cert = new X509Certificate(await read(process.env.FAKE_DIRECTORY + '/cert.pem'));
        check(head.alg === 'PS256' && head.typ === 'JWT' && head['x5t#S256'] === createHash('sha256').update(cert.raw).digest('base64url'));
        check(claims.aud === url.href && claims.iss === form.get('client_id') && claims.sub === claims.iss);
        const now = Math.floor(Date.now()/1000);
        check(claims.exp - claims.nbf === 300 && claims.iat === claims.nbf && Math.abs(now - claims.nbf) < 10 && /^[a-f0-9-]{36}$/.test(claims.jti));
        check(verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), { key: cert.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(parts[2], 'base64url')));
        await trace({ stage: 'token', assertionVerified: true });
        if (mode === 'token-error') return new Response(marker, { status: 403 });
        if (mode === 'token-redirect') throw new Error('redirect ' + marker);
        if (mode === 'token-malformed') return new Response(marker);
        if (mode === 'token-opaque') return new Response(JSON.stringify({ token_type: 'Bearer', access_token: marker }));
        return new Response(JSON.stringify({ token_type: 'Bearer', access_token: accessToken }));
      }
      check(calls.length === 1 && url.origin === 'https://graph.microsoft.com' && url.pathname === ${JSON.stringify(`/v1.0/users/${encodeURIComponent(mailbox)}/messages`)});
      check(options.method === 'GET' && !Object.hasOwn(options, 'body') && options.headers.accept === 'application/json' && options.headers.authorization === 'Bearer ' + accessToken);
      const query = [...url.searchParams.entries()];
      await trace({ stage: 'messages', query });
      check(JSON.stringify(query) === JSON.stringify([['$top','10'], ['$orderby','receivedDateTime desc'], ['$select','internetMessageHeaders']]));
      if (mode === 'graph-error') return new Response(marker, { status: 403 });
      if (mode === 'rate-limit') return new Response(marker, { status: 429 });
      if (mode === 'server-error') return new Response(marker, { status: 503 });
      if (mode === 'redirect') return new Response(marker, { status: 302, headers: { location: 'https://foreign.example.invalid/' + marker } });
      if (mode === 'foreign-error') throw new Error('foreign response ' + marker + ${JSON.stringify(mailbox)});
      if (mode === 'malformed') return new Response(marker);
      if (mode === 'oversized') return new Response('x'.repeat(1048577));
      if (mode === 'oversized-length') return new Response('{}', { headers: { 'content-length': '1048577' } });
      if (mode === 'invalid-length') return new Response('{}', { headers: { 'content-length': marker } });
      return new Response(process.env.FAKE_RESPONSE);
    };
  `,
  );
  let result;
  try {
    const output = await exec(process.execPath, ["--import", preload, script, ...args], {
      timeout: 20000,
      maxBuffer: 8192,
      env: {
        PATH: process.env.PATH,
        GRAPH_GATE_CREDS: credsPath,
        GRAPH_GATE_MAILBOX: mailbox,
        FAKE_DIRECTORY: directory,
        FAKE_SANDBOX: sandbox,
        FAKE_TRACE: trace,
        FAKE_MODE: mode,
        FAKE_RESPONSE: JSON.stringify(response),
        FAKE_ROLES: JSON.stringify(roles),
        ...env,
      },
    });
    result = { ...output, exit: 0 };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    result = { stdout: error.stdout, stderr: error.stderr, exit: error.code };
  }
  const calls = await readFile(trace, "utf8")
    .then(JSON.parse)
    .catch(() => []);
  expect(result.stderr).toBe("");
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(result.stdout).not.toMatch(
    new RegExp(
      `${privateMarker}|${mailbox}|${appId}|${tenantId}|synthetic-signature|${certThumbprint}|${certSha256}|stack|key.pem|cert.pem|creds.json`,
      "u",
    ),
  );
  return { ...result, report: JSON.parse(result.stdout), calls };
}

function denied(result, stage, calls) {
  expect(result.exit).toBe(1);
  expect(result.report).toMatchObject({
    classification: "denied",
    stage,
    body: null,
    bodyPreview: null,
  });
  expect(result.calls).toHaveLength(calls);
}

describe("Graph header capability public CLI with synthetic process edges", () => {
  it("requests exactly headers only on one bounded recent page and verifies the certificate assertion", async () => {
    const result = await cli();
    expect(result.exit).toBe(0);
    expect(result.calls).toEqual([
      { stage: "token", assertionVerified: true },
      {
        stage: "messages",
        query: [
          ["$top", "10"],
          ["$orderby", "receivedDateTime desc"],
          ["$select", "internetMessageHeaders"],
        ],
      },
    ]);
    expect(result.report).toMatchObject({
      classification: "present",
      stage: "complete",
      httpStatus: 200,
      body: false,
      bodyPreview: false,
      messageCount: 1,
      messagesWithAuthenticationResults: 1,
      otherHeaderCount: 1,
      headerCounts: {
        "authentication-results": 1,
        "received-spf": 1,
        "arc-authentication-results": 1,
        from: 1,
      },
    });
    expect(result.report.request.messages.url).toBe(
      "https://graph.microsoft.com/v1.0/users/{mailbox}/messages?$top=10&$orderby=receivedDateTime%20desc&$select=internetMessageHeaders",
    );
  });
  it("accepts SHA256 credential thumbprints without changing the assertion algorithm", async () => {
    expect((await cli({ creds: { certThumbprint: certSha256.toUpperCase() } })).exit).toBe(0);
  });
  it("aggregates duplicates and ten messages but never follows a nextLink", async () => {
    const response = normal();
    response.value = Array.from({ length: 10 }, () => ({
      internetMessageHeaders: [
        { name: "Authentication-Results", value: privateMarker },
        { name: "AUTHENTICATION-RESULTS", value: privateMarker },
      ],
    }));
    const result = await cli({ response });
    expect(result.exit).toBe(0);
    expect(result.report.headerCounts).toEqual({ "authentication-results": 20 });
    expect(result.report.messagesWithAuthenticationResults).toBe(10);
    expect(result.calls).toHaveLength(2);
  });
  it.each([
    { value: [] },
    { value: [{}] },
    { value: [{ internetMessageHeaders: null }] },
    { value: [{ internetMessageHeaders: [] }] },
    {
      value: [
        { internetMessageHeaders: [{ name: "ARC-Authentication-Results", value: privateMarker }] },
      ],
    },
  ])("does not pass absent headers or an empty sample %#", async (response) => {
    const result = await cli({ response });
    expect(result.exit).toBe(1);
    expect(result.report).toMatchObject({
      classification: "absent",
      body: false,
      bodyPreview: false,
    });
  });
  it.each(["body", "bodyPreview", "BODY", "BodyPreview"])(
    "rejects body-bearing fields even when empty: %s",
    async (field) => {
      const response = normal();
      response.value[0][field] = null;
      const result = await cli({ response });
      expect(result.exit).toBe(1);
      expect(result.report.classification).toBe("body-bearing");
      expect(result.report[field.toLowerCase() === "body" ? "body" : "bodyPreview"]).toBe(true);
      expect(result.report.headerCounts).toBeUndefined();
    },
  );
  it("detects nested body fields in a foreign success envelope without printing that envelope", async () => {
    const result = await cli({
      response: {
        error: { message: privateMarker, nested: { body: privateMarker, bodyPreview: "" } },
      },
    });
    expect(result.report).toMatchObject({
      classification: "body-bearing",
      body: true,
      bodyPreview: true,
    });
  });
  it("never echoes custom or malformed header names that can encode private data", async () => {
    const response = normal();
    response.value[0].internetMessageHeaders.push({
      name: `${mailbox}\n${privateMarker}`,
      value: privateMarker,
    });
    const result = await cli({ response });
    expect(result.exit).toBe(0);
    expect(result.report.otherHeaderCount).toBe(2);
  });
  it.each([
    "graph-error",
    "rate-limit",
    "server-error",
    "redirect",
    "foreign-error",
    "malformed",
    "oversized",
    "oversized-length",
    "invalid-length",
  ])(
    "fails closed without echoing upstream errors, redirect locations, or response contents: %s",
    async (mode) => {
      denied(await cli({ mode }), "messages", 2);
    },
  );
  it.each(["token-error", "token-redirect", "token-malformed", "token-opaque", "delegated"])(
    "fails authentication privately with no Graph request: %s",
    async (mode) => {
      denied(await cli({ mode }), "token", 1);
    },
  );
  it.each(
    [[], ["Mail.Read"], ["Mail.ReadWrite"], ["Mail.ReadBasic.All", "Mail.Read"], ["other"]].map(
      (roles) => ({ roles }),
    ),
  )("refuses a token lacking the sole basic-read application role %#", async (fixture) => {
    denied(await cli(fixture), "token", 1);
  });
  it.each([
    { GRAPH_GATE_CREDS: "" },
    { GRAPH_GATE_MAILBOX: "" },
    { GRAPH_GATE_MAILBOX: privateMarker },
    { GRAPH_GATE_MAILBOX: "probe@example.invalid/messages?select=body" },
    { GRAPH_GATE_CREDS: `/${privateMarker}/creds.json` },
    { GRAPH_GATE_CREDS: "relative/creds.json" },
  ])("fails missing/malformed configuration without exposing input %#", async (env) => {
    denied(await cli({ env }), "configuration", 0);
  });
  it.each([
    { tenantId: privateMarker },
    { appId: `${tenantId}/foreign` },
    { certThumbprint: "a".repeat(40) },
    { certPath: "../../foreign" },
    { keyPath: "/foreign/key.pem" },
    { keyPath: "graph/cert.pem" },
  ])("refuses malformed credential data or certificate/key mismatch %#", async (creds) => {
    denied(await cli({ creds }), "configuration", 0);
  });
  it.each(["fs-error", "symlink", "large-file"])(
    "sanitizes filesystem failures and rejects escapes/oversize: %s",
    async (mode) => {
      denied(await cli({ mode }), "configuration", 0);
    },
  );
  it("rejects extra command-line arguments without echoing them", async () => {
    denied(await cli({ args: [privateMarker] }), "configuration", 0);
  });
  it.each([
    { value: Array.from({ length: 11 }, () => ({})) },
    { value: privateMarker },
    { error: { message: privateMarker } },
    { value: [null] },
    { value: [{ internetMessageHeaders: privateMarker }] },
    { value: [{ internetMessageHeaders: [{ name: 123, value: privateMarker }] }] },
    {
      value: [
        {
          internetMessageHeaders: Array.from({ length: 1001 }, () => ({
            name: "Authentication-Results",
            value: privateMarker,
          })),
        },
      ],
    },
  ])("fails closed on malformed/over-budget response shapes %#", async (response) => {
    denied(await cli({ response }), "messages", 2);
  });
});
