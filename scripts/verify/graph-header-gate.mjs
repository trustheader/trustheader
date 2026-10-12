#!/usr/bin/env node
/* global fetch, AbortSignal, TextDecoder, console */
import {
  constants,
  createHash,
  createPrivateKey,
  randomUUID,
  sign,
  X509Certificate,
} from "node:crypto";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const GUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const MAX_BYTES = 1024 * 1024;
const REQUEST = {
  token: {
    method: "POST",
    url: "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token",
    contentType: "application/x-www-form-urlencoded",
    fields: ["client_id", "scope", "grant_type", "client_assertion_type", "client_assertion"],
    scope: "https://graph.microsoft.com/.default",
    grantType: "client_credentials",
    assertionType: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    assertionAlgorithm: "PS256",
  },
  messages: {
    method: "GET",
    url: "https://graph.microsoft.com/v1.0/users/{mailbox}/messages?$top=10&$orderby=receivedDateTime%20desc&$select=internetMessageHeaders",
    accept: "application/json",
    authorization: "Bearer {token}",
  },
  redirects: "error",
  retries: 0,
  pages: 1,
  timeoutMsPerRequest: 15000,
};
// Unknown/custom names can themselves encode private data. Only these fixed names may leave memory.
const HEADER_NAMES = [
  "authentication-results",
  "arc-authentication-results",
  "arc-seal",
  "arc-message-signature",
  "received-spf",
  "dkim-signature",
  "received",
  "return-path",
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "date",
  "message-id",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
];
function fail() {
  throw new Error("Graph header gate failed closed");
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function contained(root, file) {
  const relative = path.relative(root, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
async function boundedFile(file, limit) {
  const handle = await open(file, "r");
  try {
    if (!(await handle.stat()).isFile()) fail();
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > limit) fail();
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}
async function credentialFile(root, relative) {
  if (typeof relative !== "string" || relative.length === 0 || path.isAbsolute(relative)) fail();
  const file = path.resolve(root, relative);
  if (!contained(root, file)) fail();
  const resolved = await realpath(file);
  if (!contained(root, resolved)) fail();
  return boundedFile(resolved, 65536);
}
async function credentials(file) {
  if (typeof file !== "string" || !path.isAbsolute(file) || path.basename(file) !== "creds.json")
    fail();
  let tree = path.dirname(file);
  while (path.basename(tree) !== "credentials") {
    const parent = path.dirname(tree);
    if (parent === tree) fail();
    tree = parent;
  }
  const root = await realpath(tree);
  const resolved = await realpath(file);
  if (!contained(root, resolved)) fail();
  const creds = JSON.parse((await boundedFile(resolved, 16384)).toString("utf8"));
  if (
    !record(creds) ||
    !GUID.test(creds.appId) ||
    !GUID.test(creds.tenantId) ||
    typeof creds.certThumbprint !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(creds.certThumbprint)
  )
    fail();
  const cert = new X509Certificate(await credentialFile(root, creds.certPath));
  const key = createPrivateKey(await credentialFile(root, creds.keyPath));
  const digest = createHash(creds.certThumbprint.length === 40 ? "sha1" : "sha256")
    .update(cert.raw)
    .digest("hex");
  if (
    digest !== creds.certThumbprint.toLowerCase() ||
    key.asymmetricKeyType !== "rsa" ||
    key.asymmetricKeyDetails.modulusLength < 2048 ||
    !cert.checkPrivateKey(key) ||
    Date.parse(cert.validFrom) > Date.now() ||
    Date.parse(cert.validTo) <= Date.now()
  )
    fail();
  return { creds, cert, key };
}
function assertion(creds, cert, key, audience) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({
    alg: "PS256",
    typ: "JWT",
    "x5t#S256": createHash("sha256").update(cert.raw).digest("base64url"),
  });
  const claims = encode({
    aud: audience,
    iss: creds.appId,
    sub: creds.appId,
    jti: randomUUID(),
    iat: now,
    nbf: now,
    exp: now + 300,
  });
  const input = `${head}.${claims}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }).toString("base64url")}`;
}
async function boundedJson(response, limit) {
  if (response.body === null) fail();
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > limit)) fail();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) fail();
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
function bodyFields(value) {
  const flags = { body: false, bodyPreview: false };
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== "object") continue;
    for (const [key, child] of Object.entries(item)) {
      if (key.toLowerCase() === "body") flags.body = true;
      if (key.toLowerCase() === "bodypreview") flags.bodyPreview = true;
      if (child !== null && typeof child === "object") pending.push(child);
    }
  }
  return flags;
}
function summarize(value) {
  const flags = bodyFields(value);
  if (flags.body || flags.bodyPreview) return { classification: "body-bearing", ...flags };
  if (!record(value) || !Array.isArray(value.value) || value.value.length > 10) fail();
  const counts = Object.fromEntries(HEADER_NAMES.map((name) => [name, 0]));
  let otherHeaderCount = 0;
  let messagesWithAuthenticationResults = 0;
  for (const message of value.value) {
    if (!record(message)) fail();
    const headers = message.internetMessageHeaders;
    if (headers === undefined || headers === null) continue;
    if (!Array.isArray(headers) || headers.length > 1000) fail();
    let auth = false;
    for (const header of headers) {
      if (!record(header) || typeof header.name !== "string") fail();
      const name = header.name.toLowerCase();
      if (Object.hasOwn(counts, name)) counts[name] += 1;
      else otherHeaderCount += 1;
      if (name === "authentication-results") auth = true;
    }
    if (auth) messagesWithAuthenticationResults += 1;
  }
  return {
    classification: messagesWithAuthenticationResults > 0 ? "present" : "absent",
    ...flags,
    messageCount: value.value.length,
    messagesWithAuthenticationResults,
    headerCounts: Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0)),
    otherHeaderCount,
  };
}
async function main() {
  const result = {
    request: REQUEST,
    classification: "denied",
    stage: "configuration",
    httpStatus: null,
    body: null,
    bodyPreview: null,
  };
  try {
    if (process.argv.length !== 2) fail();
    const mailbox = process.env.GRAPH_GATE_MAILBOX;
    if (
      typeof mailbox !== "string" ||
      mailbox.length > 254 ||
      !(GUID.test(mailbox) || /^[a-z0-9._+-]+@[a-z0-9.-]+$/iu.test(mailbox))
    )
      fail();
    const { creds, cert, key } = await credentials(process.env.GRAPH_GATE_CREDS);
    result.stage = "token";
    const tokenUrl = `https://login.microsoftonline.com/${creds.tenantId}/oauth2/v2.0/token`;
    const form = new URLSearchParams({
      client_id: creds.appId,
      scope: REQUEST.token.scope,
      grant_type: REQUEST.token.grantType,
      client_assertion_type: REQUEST.token.assertionType,
      client_assertion: assertion(creds, cert, key, tokenUrl),
    });
    const tokenResponse = await fetch(tokenUrl, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": REQUEST.token.contentType },
      body: form.toString(),
      signal: AbortSignal.timeout(15000),
    });
    result.httpStatus = tokenResponse.status;
    if (tokenResponse.status !== 200) fail();
    const token = await boundedJson(tokenResponse, 65536);
    if (
      !record(token) ||
      token.token_type?.toLowerCase() !== "bearer" ||
      typeof token.access_token !== "string" ||
      token.access_token.length > 32768 ||
      !/^[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+$/iu.test(token.access_token)
    )
      fail();
    // Diagnostic least-privilege preflight only, not JWT verification. The token came directly from
    // the fixed TLS token endpoint; Graph validates it. Never use decoded claims as product identity.
    const claims = JSON.parse(
      Buffer.from(token.access_token.split(".")[1], "base64url").toString("utf8"),
    );
    if (
      !record(claims) ||
      !Array.isArray(claims.roles) ||
      claims.roles.length !== 1 ||
      claims.roles[0] !== "Mail.ReadBasic.All" ||
      Object.hasOwn(claims, "scp")
    )
      fail();
    result.stage = "messages";
    result.httpStatus = null;
    const url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/messages?$top=10&$orderby=receivedDateTime%20desc&$select=internetMessageHeaders`;
    const response = await fetch(url, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json", authorization: `Bearer ${token.access_token}` },
      signal: AbortSignal.timeout(15000),
    });
    result.httpStatus = response.status;
    if (response.status !== 200) fail();
    Object.assign(result, summarize(await boundedJson(response, MAX_BYTES)));
    result.stage = "complete";
  } catch {
    // Never print exception messages/stacks, response text, header values, or configuration values.
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.classification === "present" ? 0 : 1;
}
await main();
