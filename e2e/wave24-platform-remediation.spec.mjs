import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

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
  const entitiesBody = await entitiesResponse.json();
  const candidate = entitiesBody?.data?.entities?.find((entity) => {
    const platformKey = entity.key?.startsWith("catalogue:")
      ? entity.key.slice("catalogue:".length)
      : null;
    return (
      platformProof.has(platformKey) &&
      typeof entity.compliancePercent === "number" &&
      entity.compliancePercent < 100 &&
      entity.addresses?.some(
        (address) =>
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
  const address = candidate.addresses.find((item) => item.messageCount > item.passingMessages);
  const platformKey = candidate.key.slice("catalogue:".length);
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
  await expect(remediation).toContainText(platformProof.get(platformKey));
  await expect(
    remediation.getByText("Official sources, verified 25 Aug 2026", { exact: true }),
  ).toBeVisible();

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
