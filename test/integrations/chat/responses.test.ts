import { describe, expect, it, vi } from "vitest";

import {
  chatResultText,
  createTeamsReplyCapability,
  MAX_CHAT_RESPONSE_TEXT_BYTES,
  slackEphemeralResponse,
  TEAMS_BOT_TOKEN_URL,
} from "../../../src/integrations/chat/responses";

describe("chat platform responses", () => {
  it("renders a bounded ephemeral Slack posture result", async () => {
    const text = chatResultText(
      { kind: "query-posture", policyDomain: "example.invalid" },
      {
        status: "ok",
        detail: {
          kind: "posture",
          policyDomain: "example.invalid",
          score: 92,
          grade: "A",
          outcome: "complete",
          finishedAt: "2026-09-03T09:00:00.000Z",
        },
      },
    );
    const response = slackEphemeralResponse(200, text);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      response_type: "ephemeral",
      text: "example.invalid: 92/100, grade A, complete.",
    });
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
      MAX_CHAT_RESPONSE_TEXT_BYTES,
    );
  });

  it("uses only the fixed OAuth endpoint and verified Activity reply URL without redirects", async () => {
    const accessToken = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    const clientSecret = crypto.randomUUID();
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return requests.length === 1
        ? Response.json({ token_type: "Bearer", access_token: accessToken })
        : new Response(null, { status: 201 });
    });
    const replies = createTeamsReplyCapability({
      appId: "app-test",
      getClientSecret: async () => clientSecret,
      fetch: request as typeof fetch,
    });

    await expect(
      replies.reply({
        serviceUrl: "https://smba.example.invalid/uk/",
        conversationId: "conversation/test",
        activityId: "activity test",
        text: "Operation completed.",
      }),
    ).resolves.toEqual({ status: "sent" });
    expect(requests.map(({ url }) => url)).toEqual([
      TEAMS_BOT_TOKEN_URL,
      "https://smba.example.invalid/uk/v3/conversations/conversation%2Ftest/activities/activity%20test",
    ]);
    expect(requests.every(({ init }) => init?.redirect === "manual")).toBe(true);
    expect(requests[1]?.init?.headers).toEqual(
      expect.objectContaining({ authorization: `Bearer ${accessToken}` }),
    );
  });

  it("fails closed on redirects and oversized OAuth responses", async () => {
    const clientSecret = crypto.randomUUID();
    const redirecting = createTeamsReplyCapability({
      appId: "app-test",
      getClientSecret: async () => clientSecret,
      fetch: async () => new Response(null, { status: 302 }),
    });
    await expect(
      redirecting.reply({
        serviceUrl: "https://smba.example.invalid/",
        conversationId: "conversation-test",
        activityId: "activity-test",
        text: "Operation completed.",
      }),
    ).resolves.toEqual({ status: "unavailable" });

    const oversized = createTeamsReplyCapability({
      appId: "app-test",
      getClientSecret: async () => clientSecret,
      fetch: async () =>
        new Response("x", {
          status: 200,
          headers: { "content-length": "16385" },
        }),
    });
    await expect(
      oversized.reply({
        serviceUrl: "https://smba.example.invalid/",
        conversationId: "conversation-test",
        activityId: "activity-test",
        text: "Operation completed.",
      }),
    ).resolves.toEqual({ status: "unavailable" });
  });
});
