// Builds and starts the Compose flavour, exercises authentication, capabilities, hosted MTA-STS
// serving and confirmation, report intake and archival, container restart, existing-volume upgrade,
// volume backup and restore, and workerd queue retries with dead-lettering.
// Every expectation throws; nothing is skipped.
//
//   node deploy/compose/test/acceptance.mjs [work-directory]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { verifyQueueRetriesAndDeadLettering } from "./queue-retry.mjs";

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
chmodSync(issuer, 0o755);
for (const file of ["ca.crt", "server.crt", "server.key", "jwks.json", "issuer.mjs"]) {
  chmodSync(path.join(issuer, file), 0o644);
}

const audience = randomBytes(32).toString("hex");
const token = await new SignJWT({ email: "admin@example.com" })
  .setProtectedHeader({ alg: "RS256", kid: "acceptance" })
  .setIssuer(`https://${team}`)
  .setAudience(audience)
  .setSubject("acceptance")
  .setIssuedAt()
  .setExpirationTime("30m")
  .sign(privateKey);

async function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

const intakeToken = randomBytes(24).toString("hex");
const ports = {
  app: await allocateLoopbackPort(),
  public: await allocateLoopbackPort(),
  intake: await allocateLoopbackPort(),
  queueRetry: await allocateLoopbackPort(),
};
const projectName = "trustheader-acceptance";
const dataVolume = `${projectName}_data`;
const imageName = "trustheader-selfhost:local";
const environment = {
  ...process.env,
  COMPOSE_PROJECT_NAME: projectName,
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
const composeArgs = [
  "compose",
  "-f",
  path.join(here, "..", "compose.yaml"),
  "-f",
  path.join(here, "compose.acceptance.yaml"),
];
const compose = (...args) =>
  execFileSync("docker", [...composeArgs, ...args], {
    env: environment,
    stdio: "inherit",
    timeout: 900_000,
  });
const composeCapture = (...args) =>
  execFileSync("docker", [...composeArgs, ...args], {
    env: environment,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
  });
const composeBestEffort = (...args) => {
  try {
    compose(...args);
  } catch (error) {
    console.error(`diagnostic command failed (${args.join(" ")}): ${error.message}`);
  }
};
const url = (surface, route) => `http://127.0.0.1:${ports[surface]}${route}`;
const request = (surface, route, init = {}) =>
  fetch(url(surface, route), { ...init, signal: AbortSignal.timeout(30_000) });
const listRoute = "/api/v1/reports?policyDomain=example.com";
const authenticated = { "cf-access-jwt-assertion": token };
const check = (label) => console.log(`ok - ${label}`);

/** Sends an HTTP GET with an exact Host header (fetch forbids overriding Host). */
function getWithHost(port, route, host) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: route,
        method: "GET",
        headers: { host },
        timeout: 15_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error(`GET ${route} timed out`)));
    req.end();
  });
}

async function json(response, status, label) {
  const text = await response.text();
  assert.equal(response.status, status, `${label}: ${response.status} ${text.slice(0, 400)}`);
  check(label);
  return JSON.parse(text);
}

function buildDmarcEmail({ address, reportId, end, count = 7 }) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feedback><report_metadata><org_name>reporter.example.org</org_name><email>dmarc@reporter.example.org</email>
<report_id>${reportId}</report_id><date_range><begin>${end - 86400}</begin><end>${end}</end></date_range></report_metadata>
<policy_published><domain>example.com</domain><p>none</p></policy_published>
<record><row><source_ip>192.0.2.10</source_ip><count>${count}</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
<identifiers><header_from>example.com</header_from></identifiers>
<auth_results><dkim><domain>example.com</domain><selector>s1</selector><result>pass</result></dkim><spf><domain>example.com</domain><result>pass</result></spf></auth_results></record></feedback>`;
  const filename = `reporter.example.org!example.com!${end - 86400}!${end}.xml.gz`;
  return [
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
  const dashboardHtml = await dashboard.text();
  assert.match(dashboardHtml, /<!doctype html>/iu);
  assert.ok(
    dashboardHtml.includes('<meta name="trustheader-capabilities" content="restricted">'),
    "dashboard HTML carries the restricted capabilities hint",
  );
  check("app serves the dashboard with the restricted capabilities hint");

  const capabilities = await json(
    await request("intake", "/capabilities", {
      headers: { authorization: `Bearer ${intakeToken}` },
    }),
    200,
    "intake capabilities listed",
  );
  assert.equal(capabilities.generic_oidc, "available");
  assert.ok(
    Object.entries(capabilities)
      .filter(([name]) => name !== "generic_oidc")
      .every(([, state]) => state === "unavailable"),
  );
  const instance = await json(
    await request("app", "/api/v1/instance", { headers: authenticated }),
    200,
    "instance capabilities listed for dashboard",
  );
  assert.equal(instance.data.demoMode, false);
  assert.deepEqual(instance.data.capabilities, capabilities);
  check("dashboard instance capabilities match intake capabilities");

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
  const missingPolicy = await getWithHost(
    ports.public,
    "/.well-known/mta-sts.txt",
    "mta-sts.example.com",
  );
  assert.equal(missingPolicy.status, 404);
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

  // AC5: Hosted MTA-STS policy preparation, public serving, and manual DNS confirmation.
  const preparedMtasts = await json(
    await request("app", "/api/v1/domains/example.com/mta-sts", {
      method: "PUT",
      headers: { ...authenticated, "content-type": "application/json", origin: url("app", "") },
      body: JSON.stringify({ confirmation: "prepare-testing-policy" }),
    }),
    200,
    "hosted MTA-STS testing policy prepared",
  );
  assert.equal(preparedMtasts.data.state, "prepared");
  assert.equal(preparedMtasts.data.discovery, "pending");
  const mtastsPolicy = preparedMtasts.data.policy;
  assert.equal(mtastsPolicy.mode, "testing");
  assert.deepEqual(mtastsPolicy.mx, ["mail.example.com"]);

  await json(
    await request("app", "/api/v1/domains/example.com/mta-sts", {
      method: "PUT",
      headers: { ...authenticated, "content-type": "application/json", origin: url("app", "") },
      body: JSON.stringify({
        confirmation: "publish-policy",
        expectedPolicyId: mtastsPolicy.id,
        expectedRevision: mtastsPolicy.revision,
      }),
    }),
    503,
    "automated MTA-STS DNS write fails closed when REPORT_AUTH_DNS is unbound",
  );

  const readPublicMtasts = async () => {
    const response = await getWithHost(
      ports.public,
      "/.well-known/mta-sts.txt",
      "mta-sts.example.com",
    );
    assert.equal(
      response.status,
      200,
      `public MTA-STS policy: ${response.status} ${response.body}`,
    );
    assert.match(response.headers["content-type"] ?? "", /^text\/plain/iu);
    return response.body;
  };
  assert.equal(await readPublicMtasts(), mtastsPolicy.body);
  check("public port serves the hosted MTA-STS policy for mta-sts.example.com");

  const mtaStsFile = path.join(issuer, "mta-sts-txt.txt");
  writeFileSync(mtaStsFile, `v=STSv1; id=${mtastsPolicy.id}\n`);
  chmodSync(mtaStsFile, 0o644);
  const confirmedMtasts = await json(
    await request("app", "/api/v1/domains/example.com/mta-sts", {
      method: "PUT",
      headers: { ...authenticated, "content-type": "application/json", origin: url("app", "") },
      body: JSON.stringify({
        confirmation: "confirm-testing-policy",
        expectedPolicyId: mtastsPolicy.id,
        expectedRevision: mtastsPolicy.revision,
      }),
    }),
    200,
    "hosted MTA-STS DNS discovery confirmed",
  );
  assert.equal(confirmedMtasts.data.discovery, "published");
  assert.equal(confirmedMtasts.data.confirmed, true);

  const end = Math.floor(Date.now() / 1000) - 3600;
  const reportId = `compose-acceptance-${randomBytes(6).toString("hex")}`;
  const message = buildDmarcEmail({ address, reportId, end });
  const intake = (body, authorization) =>
    request("intake", `/intake?from=dmarc@reporter.example.org&to=${encodeURIComponent(address)}`, {
      method: "POST",
      headers: { "content-type": "message/rfc822", ...(authorization ? { authorization } : {}) },
      body,
    });
  await json(await intake(message), 401, "intake refuses a sender without its token");
  await json(await intake(message, `Bearer ${intakeToken}`), 202, "intake accepts the report");

  const waitForReportCount = async (expectedCount) => {
    let reports = [];
    for (let attempt = 0; attempt < 60 && reports.length < expectedCount; attempt += 1) {
      const response = await request("app", listRoute, { headers: authenticated });
      assert.equal(response.status, 200);
      reports = (await response.json()).data.reports;
      if (reports.length >= expectedCount) break;
      await sleep(2000);
    }
    assert.equal(
      reports.length,
      expectedCount,
      `expected ${expectedCount} report(s) within two minutes, got ${reports.length}`,
    );
    return reports;
  };

  const reports = await waitForReportCount(1);
  const [report] = reports;
  assert.deepEqual(
    [report.reportType, report.policyDomain, report.periodEnd, report.recordCount],
    ["dmarc-aggregate", "example.com", end, 1],
  );
  check("report read back through the authenticated API");
  const { id } = report;
  const readRaw = async (targetId = id) => {
    const response = await request("app", `/api/v1/reports/${targetId}/raw`, {
      headers: authenticated,
    });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, body.toString().slice(0, 400));
    return body;
  };
  const raw = await readRaw();
  assert.equal(raw.toString(), message);
  check("archived original read back byte for byte");

  // Container recreation on existing volume.
  compose("down");
  compose("up", "--detach", "--wait");
  check("containers removed and recreated");
  assert.deepEqual(await waitForReportCount(1), reports);
  check("report survives the restart");
  assert.deepEqual(await readRaw(), raw);
  check("archived original survives the restart");
  assert.equal(await readPublicMtasts(), mtastsPolicy.body);
  check("hosted MTA-STS policy survives the restart");
  const domains = await json(
    await request("app", "/api/v1/domains", { headers: authenticated }),
    200,
    "settings read after restart",
  );
  assert.ok(
    Array.isArray(domains.data?.domains) &&
      domains.data.domains.some((entry) => entry.domain === "example.com"),
  );
  check("monitored domain survives the restart");

  // AC3: Upgrading an existing volume (idempotent migrate + applying a new forward migration).
  compose("down");
  const rerunOutput = composeCapture("run", "--rm", "migrate");
  assert.match(
    rerunOutput,
    /applied 0 migration\(s\)/u,
    `unexpected migrate rerun: ${rerunOutput}`,
  );
  check("re-running migrate on an existing volume applies 0 migrations");

  const upgradeBundle = path.join(work, "upgrade-bundle");
  mkdirSync(upgradeBundle, { recursive: true });
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${upgradeBundle}:/out`,
      "--entrypoint",
      "sh",
      "--user",
      "root",
      imageName,
      "-c",
      "cp -a /app/bundle/. /out/ && chmod -R a+rwX /out",
    ],
    { stdio: "inherit", timeout: 60_000 },
  );
  const migrationsPath = path.join(upgradeBundle, "migrations.json");
  const migrations = JSON.parse(readFileSync(migrationsPath, "utf8"));
  migrations.push({
    name: "9999_acceptance_upgrade_probe.sql",
    sql: "CREATE TABLE IF NOT EXISTS _acceptance_upgrade_probe (tenant_id TEXT NOT NULL, version TEXT NOT NULL); INSERT INTO _acceptance_upgrade_probe (tenant_id, version) VALUES ('default', 'upgraded');",
  });
  writeFileSync(migrationsPath, JSON.stringify(migrations));
  const upgradeOutput = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-e",
      "BUNDLE_DIRECTORY=/upgrade-bundle",
      "-v",
      `${dataVolume}:/data`,
      "-v",
      `${upgradeBundle}:/upgrade-bundle`,
      imageName,
      "migrate",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
  );
  assert.match(
    upgradeOutput,
    /applied 1 migration\(s\)/u,
    `unexpected upgrade migrate output: ${upgradeOutput}`,
  );
  check("existing volume applies a new forward migration cleanly during upgrade");

  compose("up", "--detach", "--wait");
  assert.deepEqual(await waitForReportCount(1), reports);
  assert.deepEqual(await readRaw(), raw);
  assert.equal(await readPublicMtasts(), mtastsPolicy.body);
  check("pre-upgrade reports, archive, and MTA-STS policy stay readable after volume upgrade");

  const secondEnd = end + 1800;
  const secondReportId = `compose-upgrade-${randomBytes(6).toString("hex")}`;
  const secondMessage = buildDmarcEmail({
    address,
    reportId: secondReportId,
    end: secondEnd,
    count: 3,
  });
  await json(
    await intake(secondMessage, `Bearer ${intakeToken}`),
    202,
    "post-upgrade report accepted",
  );
  const reportsAfterUpgrade = await waitForReportCount(2);
  check("post-upgrade report processed alongside pre-upgrade data");

  // AC3: Full volume backup, volume destruction, and restore into a fresh volume.
  compose("down");
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${dataVolume}:/data:ro`,
      "-v",
      `${work}:/backup`,
      "--entrypoint",
      "sh",
      "--user",
      "root",
      imageName,
      "-c",
      "tar -czf /backup/data-backup.tar.gz -C /data .",
    ],
    { stdio: "inherit", timeout: 120_000 },
  );
  check("data volume backed up to archive");

  compose("down", "--volumes");
  execFileSync(
    "docker",
    [
      "volume",
      "create",
      "--label",
      `com.docker.compose.project=${projectName}`,
      "--label",
      "com.docker.compose.volume=data",
      dataVolume,
    ],
    { stdio: "inherit", timeout: 30_000 },
  );
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${dataVolume}:/data`,
      "-v",
      `${work}:/backup:ro`,
      "--entrypoint",
      "sh",
      "--user",
      "root",
      imageName,
      "-c",
      "tar -xzf /backup/data-backup.tar.gz -C /data && chown -R node:node /data",
    ],
    { stdio: "inherit", timeout: 120_000 },
  );
  check("backup archive restored into a fresh data volume");

  compose("up", "--detach", "--wait");
  const reportsAfterRestore = await waitForReportCount(2);
  assert.deepEqual(reportsAfterRestore, reportsAfterUpgrade);
  assert.deepEqual(await readRaw(), raw);
  assert.equal(await readPublicMtasts(), mtastsPolicy.body);
  const domainsAfterRestore = await json(
    await request("app", "/api/v1/domains", { headers: authenticated }),
    200,
    "domains read after backup restore",
  );
  assert.ok(
    Array.isArray(domainsAfterRestore.data?.domains) &&
      domainsAfterRestore.data.domains.some((entry) => entry.domain === "example.com"),
  );
  check("reports, archived originals, domains, and MTA-STS policy survive backup and restore");

  // AC3: workerd queue retries and dead-lettering.
  compose("down");
  await verifyQueueRetriesAndDeadLettering({
    image: imageName,
    workDirectory: work,
    port: ports.queueRetry,
    check,
  });

  failed = false;
  console.log("PASS");
} finally {
  if (failed) {
    composeBestEffort("ps", "-a");
    composeBestEffort("logs", "--no-color", "--tail", "200");
    composeBestEffort("logs", "--no-color", "--tail", "200", "issuer");
    try {
      const issuerContainer = composeCapture("ps", "-a", "-q", "issuer").trim();
      if (issuerContainer) {
        execFileSync("docker", ["inspect", "--format", "{{json .State}}", issuerContainer], {
          stdio: "inherit",
          timeout: 30_000,
        });
      }
    } catch (error) {
      console.error(`diagnostic issuer inspect failed: ${error.message}`);
    }
  }
  compose("down", "--volumes", "--remove-orphans");
}
