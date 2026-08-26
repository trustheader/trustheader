import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, request as playwrightRequest, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders, baseURL } = readHarnessEnvironment();
const fixtureDomain = readFixtureDomain();

test.use({ extraHTTPHeaders: accessHeaders });

test("hosted BIMI assets serve anonymously while reporting evidence stays explicit", async ({
  page,
}) => {
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const matches = (domainsBody?.data?.domains ?? []).filter(
    /** @param {{ domain?: unknown, isActive?: unknown }} item */
    (item) => item?.domain === fixtureDomain && item?.isActive === true,
  );
  expect(
    matches,
    `active fixture domain ${fixtureDomain} must be present exactly once`,
  ).toHaveLength(1);

  const logo =
    '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Wave 27 fixture</title><rect width="100" height="100"/></svg>';
  const certificate = createCertificate(fixtureDomain);
  const hostedPath = `/api/v1/domains/${encodeURIComponent(fixtureDomain)}/hosted-bimi`;
  const logoUpload = await page.request.put(`${hostedPath}/logo`, {
    headers: { ...accessHeaders, "content-type": "image/svg+xml" },
    data: logo,
  });
  expect(logoUpload.ok()).toBe(true);
  const certificateUpload = await page.request.put(`${hostedPath}/certificate`, {
    headers: { ...accessHeaders, "content-type": "application/pem-certificate-chain" },
    data: certificate,
  });
  expect(certificateUpload.ok()).toBe(true);

  const hostedResponse = await page.request.get(hostedPath, {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(hostedResponse.ok()).toBe(true);
  const hostedBody = await hostedResponse.json();
  expect(hostedBody?.status).toBe("ok");
  const record = hostedBody?.data?.record;
  expect(typeof record).toBe("string");
  expect(hostedBody?.data?.ready).toBe(true);
  expect(hostedBody?.data?.publishing).toContain("does not publish DNS");
  const locations = locationsFromRecord(record);
  expect(locations.logo.pathname).toBe(`/bimi/${fixtureDomain}/logo.svg`);
  expect(locations.certificate.pathname).toBe(`/bimi/${fixtureDomain}/certificate.pem`);

  const anonymous = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const logoResponse = await anonymous.get(locations.logo.href);
    expect(logoResponse.status()).toBe(200);
    expect(logoResponse.headers()["content-type"]).toContain("image/svg+xml");
    await expect(logoResponse.text()).resolves.toBe(logo);
    const logoHead = await anonymous.head(locations.logo.href);
    expect(logoHead.status()).toBe(200);
    expect(logoHead.headers()["content-type"]).toContain("image/svg+xml");

    const certificateResponse = await anonymous.get(locations.certificate.href);
    expect(certificateResponse.status()).toBe(200);
    expect(certificateResponse.headers()["content-type"]).toContain(
      "application/pem-certificate-chain",
    );
    await expect(certificateResponse.text()).resolves.toBe(certificate);
    const certificateHead = await anonymous.head(locations.certificate.href);
    expect(certificateHead.status()).toBe(200);
    expect(certificateHead.headers()["content-type"]).toContain(
      "application/pem-certificate-chain",
    );
  } finally {
    await anonymous.dispose();
  }

  const reportingPath = `/api/v1/domains/${encodeURIComponent(fixtureDomain)}/bimi-reporting`;
  const reportingResponse = await page.request.get(reportingPath, {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(reportingResponse.ok()).toBe(true);
  const reportingBody = await reportingResponse.json();
  expect(reportingBody?.status).toBe("ok");
  expect(reportingBody?.data).toMatchObject({
    policyDomain: fixtureDomain,
    state: "available",
  });
  expect(reportingBody?.data?.namespace).toEqual(expect.any(String));
  expect(reportingBody?.data?.projection).toMatchObject({ status: "available" });

  await page.goto(`/domains/${encodeURIComponent(fixtureDomain)}/bimi`);
  const screen = page.locator('[data-screen="domain-bimi"]');
  await expect(
    screen.getByRole("heading", { name: `Hosted BIMI for ${fixtureDomain}` }),
  ).toBeVisible({ timeout: 30_000 });
  const generatedRecord = screen.locator('[aria-label="Generated BIMI DNS record"]');
  await expect(
    generatedRecord.getByRole("heading", { name: "Generated BIMI DNS record" }),
  ).toBeVisible();
  await expect(generatedRecord.locator("code")).toHaveText(record);
  await expect(screen.getByText("Available report evidence", { exact: true })).toBeVisible();
  await expect(screen).toContainText(reportingBody.data.namespace);
  await expect(screen.getByRole("button", { name: /publish/iu })).toHaveCount(0);
});

function readFixtureDomain() {
  const value = process.env.WAVE27_FIXTURE_DOMAIN?.trim() ?? "";
  if (
    value === "" ||
    value !== value.toLowerCase() ||
    value.endsWith(".") ||
    !value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
    value.split(".").length < 2
  ) {
    throw new Error("WAVE27_FIXTURE_DOMAIN must be a normalized DNS domain.");
  }
  return value;
}

/** @param {string} domain */
function createCertificate(domain) {
  const directory = mkdtempSync(join(tmpdir(), "dmarc-wave27-bimi-"));
  const keyPath = join(directory, "fixture.key");
  const certificatePath = join(directory, "fixture.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certificatePath,
        "-days",
        "7",
        "-subj",
        `/CN=${domain}`,
        "-addext",
        `subjectAltName=DNS:${domain}`,
      ],
      { stdio: "ignore" },
    );
    return readFileSync(certificatePath, "utf8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** @param {unknown} record */
function locationsFromRecord(record) {
  if (typeof record !== "string") throw new Error("Hosted BIMI record was not returned.");
  const logo = /(?:^|;\s*)l=(https:\/\/[^;\s]+)/u.exec(record)?.[1];
  const certificate = /(?:^|;\s*)a=(https:\/\/[^;\s]+)/u.exec(record)?.[1];
  if (logo === undefined || certificate === undefined) {
    throw new Error("Hosted BIMI record did not contain HTTPS logo and certificate URLs.");
  }
  return { logo: new URL(logo), certificate: new URL(certificate) };
}
