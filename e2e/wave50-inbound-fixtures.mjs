import { expect } from "@playwright/test";

export const correspondent = {
  domain: "example.invalid",
  firstSeenAt: "2026-08-01T10:00:00Z",
  lastSeenAt: "2026-08-02T11:00:00Z",
  volume: 5,
  verdictMix: { pass: 1, fail: 1, none: 0, notAssessable: 1 },
  forwardedVolume: 1,
  listVolume: 1,
  firstContact: true,
  arcEvidence: [
    {
      receivedAt: "2026-08-02T10:00:00Z",
      authenticationResults: ["present"],
      seals: ["present"],
      listIdDomains: [],
      postureExclusion: "forwarded",
    },
    {
      receivedAt: "2026-08-02T11:00:00Z",
      authenticationResults: [],
      seals: [],
      listIdDomains: ["present"],
      postureExclusion: "list",
    },
  ],
};

/** @param {string} status @param {string | null} reason @param {string} remediation */
export function quality(status, reason, remediation) {
  return {
    status,
    qualityState: status,
    reason,
    remediation,
    assessedAt: "2026-08-02T11:00:00Z",
    exclusion: {
      fromScores: status !== "assessable",
      fromRates: status !== "assessable",
      visible: true,
    },
  };
}

/** @param {import('@playwright/test').Page} page @param {ReturnType<typeof quality>} state */
export async function installInboundFixtures(page, state) {
  /** @type {string[]} */
  const writes = [];
  await page.route("**/api/**", async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    writes.push(route.request().method());
    await route.abort();
  });
  await page.route("**/api/v1/inbound/correspondents**", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const pathname = new URL(route.request().url()).pathname;
    const data = pathname.endsWith("/correspondents")
      ? { correspondents: [correspondent], quality: state }
      : { correspondent, quality: state };
    await route.fulfill({ status: 200, json: { apiVersion: "v1", status: "ok", data } });
  });
  return () => expect(writes).toEqual([]);
}
