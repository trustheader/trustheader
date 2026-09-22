import process from "node:process";
import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
const platformSourceIp = requiredSourceIp("WAVE31_PLATFORM_SOURCE_IP");

test.use({ extraHTTPHeaders: accessHeaders });

const platformProof = new Map([
  ["google-workspace", "include:_spf.google.com"],
  ["microsoft-365", "include:spf.protection.outlook.com"],
  ["postmark", "Custom Return-Path"],
  ["mimecast", "DNS Authentication - Outbound Signing"],
]);

test("a failing attributed source gives the operator platform-specific remediation", async ({
  page,
}) => {
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/api/v1/")) {
      requests.push(`${url.pathname}${url.search}`);
    }
  });

  const entitiesResponse = await page.request.get("/api/v1/source-entities", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(entitiesResponse.ok()).toBe(true);
  requests.push("/api/v1/source-entities");
  /** @type {{ data?: { entities?: Array<{ key?: string, name?: string, compliancePercent?: number, addresses?: Array<{ ip: string, messageCount: number, passingMessages: number }> }> } }} */
  const entitiesBody = await entitiesResponse.json();
  const candidate = entitiesBody?.data?.entities?.find((entity) => {
    const platformKey = entity.key?.startsWith("catalogue:")
      ? entity.key.slice("catalogue:".length)
      : null;
    return (
      typeof platformKey === "string" &&
      platformProof.has(platformKey) &&
      typeof entity.compliancePercent === "number" &&
      entity.compliancePercent < 100 &&
      entity.addresses?.some(
        (address) =>
          address.ip === platformSourceIp &&
          Number.isSafeInteger(address.messageCount) &&
          Number.isSafeInteger(address.passingMessages) &&
          address.messageCount > address.passingMessages,
      )
    );
  });
  if (candidate === undefined) {
    throw new Error(
      "A failing source strongly attributed to a supported platform is required for remediation proof.",
    );
  }
  if (candidate.key === undefined || !candidate.key.startsWith("catalogue:")) {
    throw new Error("The attributed source key is malformed.");
  }
  const address = candidate.addresses?.find(
    (item) => item.ip === platformSourceIp && item.messageCount > item.passingMessages,
  );
  if (address === undefined) throw new Error("The failing source address is missing.");
  const platformKey = candidate.key.slice("catalogue:".length);
  const proof = platformProof.get(platformKey);
  if (proof === undefined || candidate.name === undefined) {
    throw new Error("The attributed platform evidence is incomplete.");
  }
  const sourceHref = `/sources/${encodeURIComponent(address.ip)}`;

  await page.goto(sourceHref);
  const remediation = page.locator(
    `[data-platform-remediation-key="${platformKey}"]#platform-remediation`,
  );

  // Population first: a generic DNS checklist or known-platform name without failing traffic
  // cannot satisfy this workflow.
  await expect(remediation).toBeVisible({ timeout: 30_000 });
  await expect(
    remediation.getByRole("heading", { name: `Authenticate ${candidate.name}` }),
  ).toBeVisible();
  await expect(remediation.getByRole("heading", { name: "SPF authorization" })).toBeVisible();
  await expect(remediation.getByRole("heading", { name: "DKIM signing" })).toBeVisible();
  await expect(
    remediation.getByRole("heading", { name: "What alignment this can achieve" }),
  ).toBeVisible();
  await expect(remediation).toContainText(proof);
  await expect(
    remediation.getByText("Official sources, verified 25 Aug 2026", { exact: true }),
  ).toBeVisible();

  // This source is part of the Wave 31 operator-overridden population. It must never be presented
  // as authentically included merely because the override admitted its rows to analytics.
  const originCells = page.locator("[data-report-inclusion-origin]");
  await expect.poll(() => originCells.count()).toBeGreaterThan(0);
  const originCount = await originCells.count();
  await expect(page.locator('[data-report-inclusion-origin="operator-included"]')).toHaveCount(
    originCount,
  );
  await expect(page.locator('[data-report-inclusion-origin="authentically-included"]')).toHaveCount(
    0,
  );

  // Measured integrated request set: three authenticated GETs. The cache-backed source drilldown
  // uses the retained source-detail response for this proof, so no separate observations GET is
  // emitted. The former four-request budget was stale; this remains read-only.
  await expect.poll(() => requests.length).toBe(3);
  expect([...requests].sort()).toEqual(
    [
      "/api/v1/source-entities",
      "/api/v1/source-entities",
      sourceHref.replace("/sources/", "/api/v1/sources/"),
    ].sort(),
  );
});

/** @param {string} name */
function requiredSourceIp(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "" || !/^[0-9a-f:.]+$/iu.test(value)) {
    throw new Error(`${name} must select a Wave 31 operator-included source IP at runtime.`);
  }
  return value;
}
