import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  confirmMtastsPublished,
  enforceMtastsBeforeFirstPublication,
  enforceMtastsWithoutReadableIncumbent,
  isCurrentMtastsPreparation,
  isCurrentMtastsPreparationGeneration,
  isMtastsInitialState,
  loadMtastsInitialState,
  MtastsInitialPreparation,
  mtastsInitialReloadKey,
  mtastsPreparationNotice,
  promoteMtastsToEnforce,
  refreshMtastsTesting,
  revertMtastsToTesting,
  setMtastsEnforceMaxAge,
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
    revision: 1,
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

  it("sends only the released confirmation and refresh PUT shapes", async () => {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      const data =
        calls.length === 1
          ? {
              ...prepared,
              discovery: "published",
              policy: {
                ...prepared.policy,
                publishedAt: "2026-09-14T12:30:00.000Z",
              },
              confirmed: true,
            }
          : {
              ...prepared,
              policy: {
                ...prepared.policy,
                id: "abcdef0123456789",
                maxAge: 3600,
              },
              refreshed: true,
            };
      return new Response(JSON.stringify({ status: "ok", data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    await confirmMtastsPublished(
      "example.invalid",
      prepared.policy.id,
      prepared.policy.revision,
      request,
    );
    await refreshMtastsTesting(
      "example.invalid",
      prepared.policy.id,
      prepared.policy.revision,
      3600,
      request,
    );
    expect(
      calls.map(({ path, options }) => ({
        path,
        method: options.method,
        body: JSON.parse(options.body),
      })),
    ).toEqual([
      {
        path: "/api/v1/domains/example.invalid/mta-sts",
        method: "PUT",
        body: {
          confirmation: "confirm-testing-policy",
          expectedPolicyId: prepared.policy.id,
          expectedRevision: prepared.policy.revision,
        },
      },
      {
        path: "/api/v1/domains/example.invalid/mta-sts",
        method: "PUT",
        body: {
          confirmation: "refresh-testing-policy",
          expectedPolicyId: prepared.policy.id,
          expectedRevision: prepared.policy.revision,
          maxAge: 3600,
        },
      },
    ]);
    expect(
      calls.every(({ options }) => options.headers["content-type"] === "application/json"),
    ).toBe(true);
  });

  it("uses the captured id and revision for both mode transitions without max_age", async () => {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      const mode = calls.length === 1 ? "enforce" : "testing";
      return new Response(
        JSON.stringify({
          status: "ok",
          data: {
            ...prepared,
            discovery: "pending",
            policy: {
              ...prepared.policy,
              mode,
              id: mode === "enforce" ? "abcdef0123456789" : prepared.policy.id,
              revision: mode === "enforce" ? 2 : 3,
            },
            [mode === "enforce" ? "promoted" : "reverted"]: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await promoteMtastsToEnforce(
      "example.invalid",
      prepared.policy.id,
      prepared.policy.revision,
      request,
    );
    await revertMtastsToTesting(
      "example.invalid",
      "abcdef0123456789",
      prepared.policy.revision + 1,
      request,
    );

    expect(calls.map(({ options }) => JSON.parse(options.body))).toEqual([
      {
        confirmation: "promote-to-enforce",
        expectedPolicyId: prepared.policy.id,
        expectedRevision: prepared.policy.revision,
      },
      {
        confirmation: "revert-to-testing",
        expectedPolicyId: "abcdef0123456789",
        expectedRevision: prepared.policy.revision + 1,
      },
    ]);
  });

  it("uses captured id, revision, and max_age for both parity transitions", async () => {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      const body = JSON.parse(options.body);
      const enforce = {
        ...prepared,
        discovery: body.confirmation === "set-enforce-max-age" ? "published" : "pending",
        policy: {
          ...prepared.policy,
          id: body.confirmation === "set-enforce-max-age" ? prepared.policy.id : "abcdef0123456789",
          mode: "enforce",
          revision: body.confirmation === "set-enforce-max-age" ? prepared.policy.revision : 2,
          maxAge: body.maxAge,
        },
        ...(body.confirmation === "set-enforce-max-age" ? { changed: false } : { enforced: true }),
      };
      return new Response(JSON.stringify({ status: "ok", data: enforce }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    await enforceMtastsBeforeFirstPublication(
      preparedDomain,
      prepared.policy.id,
      prepared.policy.revision,
      1209600,
      request,
    );
    await setMtastsEnforceMaxAge(
      preparedDomain,
      prepared.policy.id,
      prepared.policy.revision,
      86400,
      request,
    );

    expect(calls.map(({ options }) => JSON.parse(options.body))).toEqual([
      {
        confirmation: "enforce-before-first-publication",
        expectedPolicyId: prepared.policy.id,
        expectedRevision: prepared.policy.revision,
        maxAge: 1209600,
      },
      {
        confirmation: "set-enforce-max-age",
        expectedPolicyId: prepared.policy.id,
        expectedRevision: prepared.policy.revision,
        maxAge: 86400,
      },
    ]);
  });

  it("submits the distinct first-time enforce confirmation and requires an enforce result", async () => {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      return new Response(
        JSON.stringify({
          status: "ok",
          data: {
            ...prepared,
            policy: { ...prepared.policy, mode: "enforce", maxAge: 3600 },
            enforced: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await enforceMtastsWithoutReadableIncumbent(absentDomain, 3600, request);

    expect(calls.map(({ options }) => JSON.parse(options.body))).toEqual([
      { confirmation: "enforce-without-readable-incumbent", maxAge: 3600 },
    ]);
  });

  it("reports an API failure without claiming publication succeeded", async () => {
    const request = async () =>
      new Response(
        JSON.stringify({
          status: "error",
          error: { message: "Discovery does not match" },
        }),
        {
          status: 409,
        },
      );
    await expect(
      confirmMtastsPublished(
        "example.invalid",
        prepared.policy.id,
        prepared.policy.revision,
        request,
      ),
    ).rejects.toThrow("Discovery does not match");
  });

  it("rejects mutation responses that cannot establish the requested domain and outcome", async () => {
    const responseFor = (data) => async () =>
      new Response(JSON.stringify({ status: "ok", data }), { status: 200 });
    await expect(
      confirmMtastsPublished(
        "example.invalid",
        prepared.policy.id,
        responseFor({
          ...prepared,
          domain: "other.invalid",
          discovery: "published",
          confirmed: true,
        }),
      ),
    ).rejects.toThrow("invalid");
    await expect(
      refreshMtastsTesting(
        "example.invalid",
        prepared.policy.id,
        prepared.policy.revision,
        3600,
        responseFor(prepared),
      ),
    ).rejects.toThrow("invalid");
  });

  it.each(["no-mx", "null-mx"])("offers no policy action for %s", (applicability) => {
    const markup = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: { domain: absentDomain, status: "ready", initial: absent },
        applicability,
        busy: false,
      }),
    );
    expect(markup).toContain("MTA-STS does not apply");
    expect(markup).toContain("null MX");
    expect(markup).toContain("lockdown");
    expect(markup).not.toContain("<button");
  });

  it("offers a distinct enforce-first confirmation for an absent policy", () => {
    const markup = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: { domain: absentDomain, status: "ready", initial: absent },
        busy: false,
        onPrepare: () => {},
      }),
    );

    expect(markup).toContain("Prepare an MTA-STS testing policy");
    expect(markup).toContain("Prepare testing policy");
    expect(markup).toContain("Enforce without a readable incumbent");
    expect(markup).toContain("Enforce max_age in seconds");
    expect(markup).toContain("can make senders fail delivery when MX is wrong");
    expect(markup).toContain("makes the testing policy body publicly available immediately");
    expect(markup).toContain("Pending DNS discovery is not a private draft");
    expect(markup).toContain("This action does not write DNS");
    expect(markup).toMatch(/<button[^>]*>Enforce without a readable incumbent<\/button>/u);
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

  it("offers DNS-verified confirmation only while discovery is pending", () => {
    const pending = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: { domain: preparedDomain, status: "ready", initial: prepared },
        busy: false,
        onConfirmPublished: () => {},
      }),
    );
    const published = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: {
          domain: preparedDomain,
          status: "ready",
          initial: {
            ...prepared,
            discovery: "published",
            policy: {
              ...prepared.policy,
              publishedAt: "2026-09-14T12:30:00.000Z",
            },
          },
        },
        busy: false,
        onRefresh: () => {},
      }),
    );
    expect(pending).toContain("Confirm DNS discovery");
    expect(pending).not.toContain("Refresh testing policy");
    expect(published).toContain("Refresh testing policy");
    expect(published).not.toContain("Confirm DNS discovery");
  });

  it("exposes the pre-publication and published-enforce max_age confirmations", () => {
    const pending = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: { domain: preparedDomain, status: "ready", initial: prepared },
        busy: false,
        onEnforceBeforeFirstPublication: () => {},
      }),
    );
    const publishedEnforce = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: {
          domain: preparedDomain,
          status: "ready",
          initial: {
            ...prepared,
            discovery: "published",
            policy: { ...prepared.policy, mode: "enforce" },
          },
        },
        busy: false,
        onSetEnforceMaxAge: () => {},
      }),
    );
    expect(pending).toContain("Enforce before first publication");
    expect(publishedEnforce).toContain("Set enforce max_age");
    expect(publishedEnforce).toContain("max_age");
  });

  it("shows the current mode and exposes only the compatible published transition", () => {
    const testing = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: {
          domain: preparedDomain,
          status: "ready",
          initial: { ...prepared, discovery: "published" },
        },
        busy: false,
        onPromote: () => {},
      }),
    );
    const enforce = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        state: {
          domain: preparedDomain,
          status: "ready",
          initial: {
            ...prepared,
            discovery: "published",
            policy: { ...prepared.policy, mode: "enforce" },
          },
        },
        busy: false,
        onRevert: () => {},
      }),
    );
    expect(testing).toContain("Mode");
    expect(testing).toContain("testing");
    expect(testing).toContain("Promote to enforce");
    expect(testing).not.toContain("Revert to testing");
    expect(enforce).toContain("enforce");
    expect(enforce).toContain("Revert to testing");
    expect(enforce).not.toContain("Promote to enforce");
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
