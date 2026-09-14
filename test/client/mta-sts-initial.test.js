import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  isCurrentMtastsPreparation,
  isCurrentMtastsPreparationGeneration,
  isMtastsInitialState,
  loadMtastsInitialState,
  MtastsInitialPreparation,
  mtastsInitialReloadKey,
  mtastsPreparationNotice,
} from "../../src/client/domain-management.jsx";

const absent = { state: "absent", domain: "example.invalid" };
const prepared = {
  state: "prepared",
  domain: "example.invalid",
  discovery: "pending",
  policy: {
    id: "0123456789abcdef",
    mode: "testing",
    mx: ["mx.example.invalid"],
    maxAge: 86400,
    body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
    createdAt: "2026-09-14T12:00:00.000Z",
    publishedAt: null,
  },
};
const { domain: absentDomain } = absent;
const { domain: preparedDomain } = prepared;

describe("initial MTA-STS console surface", () => {
  it("accepts absent and prepared response shapes but rejects incomplete policy data", () => {
    expect(isMtastsInitialState(absent)).toBe(true);
    expect(isMtastsInitialState(prepared)).toBe(true);
    expect(
      isMtastsInitialState({
        ...prepared,
        policy: { ...prepared.policy, mode: "enforce", body: "" },
      }),
    ).toBe(false);
    expect(isMtastsInitialState({ state: "prepared", domain: preparedDomain })).toBe(false);
  });

  it("loads the authenticated stored-policy response and validates it", async () => {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      return new Response(JSON.stringify({ status: "ok", data: absent }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    await expect(loadMtastsInitialState("example.invalid", request)).resolves.toMatchObject({
      status: "ready",
      initial: absent,
    });
    expect(calls).toEqual([
      {
        path: "/api/v1/domains/example.invalid/mta-sts",
        options: { headers: { accept: "application/json" } },
      },
    ]);
  });

  it("explains the public side effect and offers preparation for an absent policy", () => {
    const markup = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: { domain: absentDomain, status: "ready", initial: absent },
        busy: false,
        onPrepare: () => {},
      }),
    );

    expect(markup).toContain("Prepare an MTA-STS testing policy");
    expect(markup).toContain("Prepare testing policy");
    expect(markup).toContain("makes the testing policy body publicly available immediately");
    expect(markup).toContain("Pending DNS discovery is not a private draft");
    expect(markup).toContain("This action does not write DNS");
    expect(markup).not.toMatch(/<button[^>]*>[^<]*(publish|enforce)/iu);
  });

  it("renders the stored id, actual mode, original timestamps, body and pending state", () => {
    const markup = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: { domain: preparedDomain, status: "ready", initial: prepared },
        busy: false,
      }),
    );

    expect(markup).toContain("Stored MTA-STS policy");
    expect(markup).toContain("0123456789abcdef");
    expect(markup).toContain("testing");
    expect(markup).toContain("Pending DNS discovery");
    expect(markup).toContain("14 Sep 2026, 12:00 UTC");
    expect(markup).toContain("version: STSv1");
    expect(markup).not.toContain("Prepare testing policy");
    expect(markup).not.toMatch(/<button[^>]*>[^<]*publish/iu);
  });

  it("describes the actual winning policy instead of assuming a testing policy was created", () => {
    const existing = {
      ...prepared,
      discovery: "published",
      policy: {
        ...prepared.policy,
        mode: "enforce",
        publishedAt: "2026-09-14T12:30:00.000Z",
      },
      created: false,
    };

    expect(mtastsPreparationNotice(existing)).toContain("existing enforce policy");
    expect(mtastsPreparationNotice(existing)).toContain("published discovery state");
    expect(mtastsPreparationNotice(existing)).not.toContain("testing policy");
  });

  it("reloads initial policy state when the selected domain activation changes", () => {
    expect(mtastsInitialReloadKey({ domain: "example.invalid", isActive: false })).not.toBe(
      mtastsInitialReloadKey({ domain: "example.invalid", isActive: true }),
    );
  });

  it("rejects fulfilled and rejected preparation work after the selected domain changes", () => {
    expect(isCurrentMtastsPreparation("second.invalid", "first.invalid", 1, 1)).toBe(false);
    expect(isCurrentMtastsPreparation("first.invalid", "first.invalid", 2, 1)).toBe(false);
    expect(isCurrentMtastsPreparation("first.invalid", "first.invalid", 2, 2)).toBe(true);
    expect(isCurrentMtastsPreparationGeneration(1, 1)).toBe(true);
    expect(isCurrentMtastsPreparationGeneration(2, 1)).toBe(false);
  });
});
