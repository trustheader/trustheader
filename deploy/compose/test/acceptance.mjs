// Builds and starts the Compose flavour, sends one synthetic DMARC aggregate report through the
// internal intake, reads it back through the authenticated API, recreates the containers and reads it
// again. Every expectation throws; nothing is skipped.
//
//   node deploy/compose/test/acceptance.mjs [work-directory]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.resolve(process.argv[2] ?? mkdtempSync(path.join(tmpdir(), "trustheader-")));
const issuer = path.join(work, "issuer");
mkdirSync(issuer, { recursive: true });

const openssl = (...args) => execFileSync("openssl", args, { cwd: issuer, stdio: "pipe" });
const team = "trustheader-acceptance.cloudflareaccess.com";
openssl(
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=acceptance CA",
  "-addext",
  "basicConstraints=critical,CA:TRUE",
  "-addext",
  "keyUsage=critical,keyCertSign",
  "-keyout",
  "ca.key",
  "-out",
  "ca.crt",
);
openssl(
  "req",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-subj",
  `/CN=${team}`,
  "-keyout",
  "server.key",
  "-out",
  "server.csr",
);
writeFileSync(
  path.join(issuer, "server.ext"),
  `subjectAltName=DNS:${team}\nextendedKeyUsage=serverAuth\n`,
);
openssl(
  "x509",
  "-req",
  "-in",
  "server.csr",
  "-CA",
  "ca.crt",
  "-CAkey",
  "ca.key",
  "-CAcreateserial",
  "-days",
  "1",
  "-extfile",
  "server.ext",
  "-out",
  "server.crt",
);

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "acceptance", alg: "RS256", use: "sig" };
writeFileSync(path.join(issuer, "jwks.json"), JSON.stringify({ keys: [jwk] }));
copyFileSync(path.join(here, "issuer.mjs"), path.join(issuer, "issuer.mjs"));
// Throwaway key read by the unprivileged container user.
chmodSync(path.join(issuer, "server.key"), 0o644);

const audience = randomBytes(32).toString("hex");
const token = await new SignJWT({ email: "admin@example.com" })
  .setProtectedHeader({ alg: "RS256", kid: "acceptance" })
  .setIssuer(`https://${team}`)
  .setAudience(audience)
  .setSubject("acceptance")
  .setIssuedAt()
  .setExpirationTime("30m")
  .sign(privateKey);

const intakeToken = randomBytes(24).toString("hex");
const ports = { app: 18787, public: 18788, intake: 18789 };
const environment = {
  ...process.env,
  COMPOSE_PROJECT_NAME: "trustheader-acceptance",
  ISSUER_DIRECTORY: issuer,
  REPORTING_DOMAIN: "reports.example.net",
  APPLICATION_BASE_URL: "https://app.example.com",
  ACCESS_TEAM_DOMAIN: `https://${team}`,
  ACCESS_POLICY_AUD: audience,
  ACCESS_ADMIN_IDENTITIES: "admin@example.com",
  INTAKE_TOKEN: intakeToken,
  APP_BIND: `127.0.0.1:${ports.app}`,
  PUBLIC_BIND: `127.0.0.1:${ports.public}`,
  INTAKE_BIND: `127.0.0.1:${ports.intake}`,
};
const compose = (...args) =>
  execFileSync(
    "docker",
    [
      "compose",
      "-f",
      path.join(here, "..", "compose.yaml"),
      "-f",
      path.join(here, "compose.acceptance.yaml"),
      ...args,
    ],
    { env: environment, stdio: "inherit", timeout: 900_000 },
  );
const url = (surface, route) => `http://127.0.0.1:${ports[surface]}${route}`;
const request = (surface, route, init = {}) =>
  fetch(url(surface, route), { ...init, signal: AbortSignal.timeout(30_000) });
const listRoute = "/api/v1/reports?policyDomain=example.com";
const authenticated = { "cf-access-jwt-assertion": token };
const check = (label) => console.log(`ok - ${label}`);

async function json(response, status, label) {
  const text = await response.text();
  assert.equal(response.status, status, `${label}: ${response.status} ${text.slice(0, 400)}`);
  check(label);
  return JSON.parse(text);
}

let failed = true;
try {
  compose("up", "--detach", "--build", "--wait");

  compose(
    "exec",
    "-T",
    "trustheader",
    "sh",
    "-c",
    "! grep -rlE 'LOCAL_ACCESS_ASSERTION|createLocalAccessTokenVerifier' /app",
  );
  check("the image carries no synthetic sign-in verifier");

  await json(await request("app", listRoute), 401, "app refuses a request without a token");
  const forged = await new SignJWT({ email: "admin@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "acceptance" })
    .setIssuer(`https://${team}`)
    .setAudience(audience)
    .setExpirationTime("30m")
    .sign((await generateKeyPair("RS256")).privateKey);
  await json(
    await request("app", listRoute, { headers: { "cf-access-jwt-assertion": forged } }),
    403,
    "app refuses a token signed by another key",
  );
  await json(
    await request("app", listRoute, { headers: authenticated }),
    200,
    "app accepts a valid token",
  );

  const anonymous = await request("app", "/");
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();
  check("app refuses the dashboard without a token");
  const dashboard = await request("app", "/", { headers: authenticated });
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /<!doctype html>/iu);
  check("app serves the dashboard to a valid token");

  for (const route of [
    "/",
    "/api/v1/reports",
    "/api/v1/domains",
    "/index.html",
    "/intake",
    "/capabilities",
  ]) {
    const response = await request("public", route, { headers: authenticated });
    assert.equal(response.status, 404, `public ${route}`);
    await response.body?.cancel();
  }
  check("public port refuses app and intake routes, with or without a token");
  const policy = await request("public", "/.well-known/mta-sts.txt", {
    headers: { host: "mta-sts.example.com" },
  });
  assert.equal(policy.status, 404);
  await policy.body?.cancel();
  check("public port serves its own routes (no policy published yet)");
  const onApp = await request("app", "/intake?from=a@example.org&to=b@reports.example.net", {
    method: "POST",
    body: "x",
  });
  assert.notEqual(onApp.status, 202);
  await onApp.body?.cancel();
  check("intake is not reachable through the app port");

  const added = await json(
    await request("app", "/api/v1/domains", {
      method: "POST",
      headers: { ...authenticated, "content-type": "application/json", origin: url("app", "") },
      body: JSON.stringify({ domain: "example.com", ingestMode: "central" }),
    }),
    201,
    "domain added through the authenticated API",
  );
  const address = JSON.stringify(added).match(/[a-z0-9]+@reports\.example\.net/u)?.[0];
  assert.ok(address, "the domain response carries a report address");

  const end = Math.floor(Date.now() / 1000) - 3600;
  const reportId = `compose-acceptance-${randomBytes(6).toString("hex")}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feedback><report_metadata><org_name>reporter.example.org</org_name><email>dmarc@reporter.example.org</email>
<report_id>${reportId}</report_id><date_range><begin>${end - 86400}</begin><end>${end}</end></date_range></report_metadata>
<policy_published><domain>example.com</domain><p>none</p></policy_published>
<record><row><source_ip>192.0.2.10</source_ip><count>7</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
<identifiers><header_from>example.com</header_from></identifiers>
<auth_results><dkim><domain>example.com</domain><selector>s1</selector><result>pass</result></dkim><spf><domain>example.com</domain><result>pass</result></spf></auth_results></record></feedback>`;
  const filename = `reporter.example.org!example.com!${end - 86400}!${end}.xml.gz`;
  const message = [
    "From: dmarc@reporter.example.org",
    `To: ${address}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${reportId}@reporter.example.org>`,
    `Subject: Report Domain: example.com Submitter: reporter.example.org Report-ID: ${reportId}`,
    "MIME-Version: 1.0",
    "Content-Type: application/gzip",
    `Content-Disposition: attachment; filename="${filename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    gzipSync(xml).toString("base64"),
    "",
  ].join("\r\n");
  const intake = (authorization) =>
    request("intake", `/intake?from=dmarc@reporter.example.org&to=${encodeURIComponent(address)}`, {
      method: "POST",
      headers: { "content-type": "message/rfc822", ...(authorization ? { authorization } : {}) },
      body: message,
    });
  await json(await intake(), 401, "intake refuses a sender without its token");
  await json(await intake(`Bearer ${intakeToken}`), 202, "intake accepts the report");

  const readReports = async () =>
    (await json(await request("app", listRoute, { headers: authenticated }), 200, "reports listed"))
      .data.reports;
  let reports = await readReports();
  for (let attempt = 0; attempt < 60 && reports.length === 0; attempt += 1) {
    await sleep(2000);
    const response = await request("app", listRoute, { headers: authenticated });
    assert.equal(response.status, 200);
    reports = (await response.json()).data.reports;
  }
  assert.equal(reports.length, 1, "the report did not reach the API within two minutes");
  const [report] = reports;
  assert.deepEqual(
    [report.reportType, report.policyDomain, report.periodEnd, report.recordCount],
    ["dmarc-aggregate", "example.com", end, 1],
  );
  check("report read back through the authenticated API");
  const { id } = report;
  const readRaw = async () => {
    const response = await request("app", `/api/v1/reports/${id}/raw`, { headers: authenticated });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, body.toString().slice(0, 400));
    return body;
  };
  const raw = await readRaw();
  assert.equal(raw.toString(), message);
  check("archived original read back byte for byte");

  const capabilities = await json(
    await request("intake", "/capabilities", {
      headers: { authorization: `Bearer ${intakeToken}` },
    }),
    200,
    "capabilities listed",
  );
  assert.equal(capabilities.generic_oidc, "available");
  assert.ok(
    Object.entries(capabilities)
      .filter(([name]) => name !== "generic_oidc")
      .every(([, state]) => state === "unavailable"),
  );
  check("generic OIDC reports available and every absent feature reports unavailable");

  compose("down");
  compose("up", "--detach", "--wait");
  check("containers removed and recreated");
  assert.deepEqual(await readReports(), reports);
  check("report survives the restart");
  assert.deepEqual(await readRaw(), raw);
  check("archived original survives the restart");
  const domains = await json(
    await request("app", "/api/v1/domains", { headers: authenticated }),
    200,
    "settings read after restart",
  );
  assert.ok(
    Array.isArray(domains.domains) &&
      domains.domains.some((entry) => entry.domain === "example.com"),
  );
  check("monitored domain survives the restart");
  failed = false;
  console.log("PASS");
} finally {
  if (failed) compose("logs", "--no-color", "--tail", "200");
  compose("down", "--volumes", "--remove-orphans");
}
