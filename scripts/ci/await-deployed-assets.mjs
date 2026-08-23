#!/usr/bin/env node
/**
 * Wait until the deployed application serves the client bundle this run built.
 *
 * A Worker deployment returns before every location serves the new assets, so a
 * browser suite started immediately after deploying can load the previous HTML
 * entry point, request a chunk that is no longer there, and report a route as
 * missing. That failure looks exactly like a real defect and is not one.
 *
 * This gate makes the difference observable: it fails loudly on a timeout rather
 * than letting the suite guess.
 */

import { readFileSync } from "node:fs";
import process from "node:process";

const TIMEOUT_MS = 180_000;
const INTERVAL_MS = 5_000;

const baseUrl = required("E2E_BASE_URL");
const clientId = required("CF_ACCESS_CLIENT_ID");
const clientSecret = required("CF_ACCESS_CLIENT_SECRET");

const builtHtml = readFileSync("dist/client/index.html", "utf8");
const expected = [...builtHtml.matchAll(/\/assets\/[A-Za-z0-9._-]+/g)].map((match) => match[0]);
if (expected.length === 0) {
  fail("The built client index references no assets, so there is nothing to wait for.");
}

const deadline = Date.now() + TIMEOUT_MS;
let lastMissing = expected;

while (Date.now() < deadline) {
  const missing = await missingAssets();
  if (missing.length === 0) {
    console.log(`Deployed assets match this build (${expected.length} referenced).`);
    process.exit(0);
  }
  lastMissing = missing;
  console.log(`Waiting for ${missing.length} asset reference(s) to appear at the deployed origin.`);
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
}

fail(
  `Deployed origin never served this build within ${TIMEOUT_MS / 1000}s. Still missing: ${lastMissing.join(", ")}`,
);

async function missingAssets() {
  const response = await fetch(new URL("/", baseUrl), {
    headers: {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
      // The point of this gate is to observe what a fresh visitor is served.
      "Cache-Control": "no-cache",
    },
    redirect: "manual",
  });
  if (response.status !== 200) {
    console.log(`Deployed origin returned ${response.status} for the entry point.`);
    return expected;
  }
  const html = await response.text();
  return expected.filter((asset) => !html.includes(asset));
}

/** @param {string} name */
function required(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") fail(`${name} is required.`);
  return value.trim();
}

/** @param {string} message */
function fail(message) {
  console.error(message);
  process.exit(1);
}
