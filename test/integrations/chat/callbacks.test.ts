import { describe, expect, it, vi } from "vitest";

import {
  type ChatAuditEvent,
  type ChatCallbackDependencies,
  type ChatIdentityCapability,
  type ChatReplayReservation,
  handleSlackCallback,
  handleTeamsCallback,
  type TeamsReplyCapability,
} from "../../../src/integrations/chat";
import { timingSafeHexEqual } from "../../../src/integrations/chat/crypto";

const now = new Date("2026-08-25T20:00:00.000Z");
const signingSecret = "test-signing-secret";

describe("chat callback authentication and authorization", () => {
  it("rejects odd-length hexadecimal signatures", async () => {
    await expect(timingSafeHexEqual("abc", "abc")).resolves.toBe(false);
  });

  it("verifies a Slack request before querying posture and audits the action", async () => {
    const harness = callbackHarness("viewer");
    const body = new URLSearchParams({
      team_id: "T_TEST",
      user_id: "U_TEST",
      channel_id: "C_TEST",
      command: "/posture",
      text: "example.invalid",
      trigger_id: "trigger-test",
    }).toString();

    const response = await handleSlackCallback(
      await signedSlackRequest(body),
      harness.dependencies,
    );

    expect(response.status).toBe(200);
    await expect(response.clone().json()).resolves.toEqual({
      response_type: "ephemeral",
      text: "Operation completed.",
    });
    expect(harness.reserveCallbackReplay).toHaveBeenCalledBefore(harness.resolveIdentity);
    expect(harness.queryPosture).toHaveBeenCalledWith({
      tenantId: "default",
      policyDomain: "example.invalid",
      actor: "operator@example.invalid",
    });
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({
        actor: "chat:slack:T_TEST:U_TEST",
        routePath: "/integrations/slack",
        outcome: 200,
      }),
    );
  });

  it.each([
    ["missing", {}],
    ["malformed", { "x-slack-request-timestamp": "not-a-time", "x-slack-signature": "v0=no" }],
    [
      "forged",
      {
        "x-slack-request-timestamp": String(now.valueOf() / 1000),
        "x-slack-signature": `v0=${"0".repeat(64)}`,
      },
    ],
  ])("rejects %s Slack authentication before identity or product reads", async (_case, headers) => {
    const harness = callbackHarness("admin");
    const response = await handleSlackCallback(
      new Request("https://public.example.invalid/integrations/slack", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: "this is deliberately not an action envelope",
      }),
      harness.dependencies,
    );

    expect(response.status).toBe(401);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.queryPosture).not.toHaveBeenCalled();
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({
        actor: "chat-security:unauthenticated",
        routePath: "/integrations/slack",
        outcome: 401,
      }),
    );
  });

  it("rejects stale Slack timestamps", async () => {
    const harness = callbackHarness("admin");
    const timestamp = Math.floor(now.valueOf() / 1000) - 301;
    const body = "command=%2Fposture&text=example.invalid";
    const response = await handleSlackCallback(
      await signedSlackRequest(body, timestamp),
      harness.dependencies,
    );
    expect(response.status).toBe(401);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
  });

  it("fails Slack closed when the production signing secret is absent", async () => {
    const harness = callbackHarness("admin");
    const { slackSigningSecret: _unset, ...dependencies } = harness.dependencies;
    const response = await handleSlackCallback(
      new Request("https://public.example.invalid/integrations/slack", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "command=%2Fposture&text=example.invalid",
      }),
      dependencies,
    );
    expect(response.status).toBe(401);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
  });

  it("denies a viewer mutation, audits it, and performs no mutation", async () => {
    const harness = callbackHarness("viewer");
    const body = new URLSearchParams({
      team_id: "T_TEST",
      user_id: "U_TEST",
      channel_id: "C_TEST",
      command: "/approve",
      text: "01K3C000000000000000000001",
      trigger_id: "trigger-test",
    }).toString();
    const response = await handleSlackCallback(
      await signedSlackRequest(body),
      harness.dependencies,
    );

    expect(response.status).toBe(403);
    expect(harness.decidePendingChange).not.toHaveBeenCalled();
    expect(harness.auditEvents).toContainEqual(expect.objectContaining({ outcome: 403 }));
  });

  it("rejects a signed callback for an unmapped identity and records the rejection", async () => {
    const harness = callbackHarness("viewer");
    harness.resolveIdentity.mockResolvedValueOnce(null);
    const body = new URLSearchParams({
      team_id: "T_UNMAPPED",
      user_id: "U_UNMAPPED",
      channel_id: "C_TEST",
      command: "/posture",
      text: "example.invalid",
      trigger_id: "trigger-test",
    }).toString();

    const response = await handleSlackCallback(
      await signedSlackRequest(body),
      harness.dependencies,
    );

    expect(response.status).toBe(403);
    expect(harness.queryPosture).not.toHaveBeenCalled();
    expect(harness.securityEvents).not.toHaveBeenCalled();
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({
        actor: "chat-security:unauthenticated",
        pathParams: { reason: "identity-unmapped" },
      }),
    );
  });

  it("stops a replayed signed Slack callback before envelope parsing or identity lookup", async () => {
    const harness = callbackHarness("operator");
    harness.reserveCallbackReplay.mockResolvedValueOnce({
      reserved: false,
      priorOutcome: "succeeded",
    });

    const response = await handleSlackCallback(
      await signedSlackRequest("this is deliberately not an action envelope"),
      harness.dependencies,
    );

    expect(response.status).toBe(200);
    expect(harness.reserveCallbackReplay).toHaveBeenCalledOnce();
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.queryPosture).not.toHaveBeenCalled();
  });

  it("returns a retryable dependency failure when identity resolution fails", async () => {
    const harness = callbackHarness("viewer");
    harness.resolveIdentity.mockRejectedValueOnce(new Error("identity-store-unavailable"));
    const body = new URLSearchParams({
      team_id: "T_TEST",
      user_id: "U_TEST",
      channel_id: "C_TEST",
      command: "/posture",
      text: "example.invalid",
      trigger_id: "trigger-test",
    }).toString();

    const response = await handleSlackCallback(
      await signedSlackRequest(body),
      harness.dependencies,
    );

    expect(response.status).toBe(503);
    expect(harness.queryPosture).not.toHaveBeenCalled();
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({
        outcome: 503,
        pathParams: expect.objectContaining({ reason: "dependency-failure" }),
      }),
    );
  });

  it("returns the prior acknowledgement for a replay without repeating a mutation", async () => {
    const harness = callbackHarness("operator");
    harness.reserve.mockResolvedValueOnce({ reserved: true, priorOutcome: null });
    harness.reserve.mockResolvedValueOnce({ reserved: false, priorOutcome: "succeeded" });
    const body = new URLSearchParams({
      team_id: "T_TEST",
      user_id: "U_TEST",
      channel_id: "C_TEST",
      command: "/acknowledge",
      text: "42",
      trigger_id: "trigger-test",
    }).toString();
    const request = await signedSlackRequest(body);

    expect((await handleSlackCallback(request.clone(), harness.dependencies)).status).toBe(200);
    expect((await handleSlackCallback(request.clone(), harness.dependencies)).status).toBe(200);
    expect(harness.acknowledgeAlert).toHaveBeenCalledTimes(1);
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({ pathParams: expect.objectContaining({ result: "replayed" }) }),
    );
  });

  it("preserves a failed prior outcome on replay without repeating a mutation", async () => {
    const harness = callbackHarness("operator");
    harness.reserve.mockResolvedValueOnce({ reserved: false, priorOutcome: "failed" });
    const body = new URLSearchParams({
      team_id: "T_TEST",
      user_id: "U_TEST",
      channel_id: "C_TEST",
      command: "/acknowledge",
      text: "42",
      trigger_id: "trigger-test",
    }).toString();

    const response = await handleSlackCallback(
      await signedSlackRequest(body),
      harness.dependencies,
    );

    expect(response.status).toBe(502);
    expect(harness.acknowledgeAlert).not.toHaveBeenCalled();
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({
        outcome: 502,
        pathParams: expect.objectContaining({ result: "failed" }),
      }),
    );
  });

  it("parses a signed Slack interaction JSON payload only after verification", async () => {
    const harness = callbackHarness("operator");
    const payload = JSON.stringify({
      team: { id: "T_TEST" },
      user: { id: "U_TEST" },
      channel: { id: "C_TEST" },
      container: { message_ts: "message-test" },
      actions: [{ action_id: "approve_change", value: "01K3C000000000000000000001" }],
    });
    const body = new URLSearchParams({ payload }).toString();
    expect(
      (await handleSlackCallback(await signedSlackRequest(body), harness.dependencies)).status,
    ).toBe(200);
    expect(harness.decidePendingChange).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "approve" }),
    );
  });

  it("accepts an otherwise bounded Slack action carrying nested message blocks", async () => {
    const harness = callbackHarness("operator");
    const payload = JSON.stringify({
      team: { id: "T_TEST" },
      user: { id: "U_TEST" },
      channel: { id: "C_TEST" },
      container: { message_ts: "message-test" },
      actions: [{ action_id: "acknowledge_alert", value: "42" }],
      message: {
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_list",
                elements: [
                  {
                    type: "rich_text_section",
                    elements: [{ type: "text", text: "bounded ignored presentation" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const response = await handleSlackCallback(
      await signedSlackRequest(new URLSearchParams({ payload }).toString()),
      harness.dependencies,
    );

    expect(response.status).toBe(200);
    expect(harness.acknowledgeAlert).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized Slack object collections after verification and before product reads", async () => {
    const harness = callbackHarness("operator");
    const payload = JSON.stringify({
      team: { id: "T_TEST" },
      user: { id: "U_TEST" },
      channel: { id: "C_TEST" },
      container: { message_ts: "message-test" },
      actions: [{ action_id: "acknowledge_alert", value: "42" }],
      ...Object.fromEntries(Array.from({ length: 28 }, (_, index) => [`extra${index}`, index])),
    });
    const response = await handleSlackCallback(
      await signedSlackRequest(new URLSearchParams({ payload }).toString()),
      harness.dependencies,
    );

    expect(response.status).toBe(400);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.acknowledgeAlert).not.toHaveBeenCalled();
  });

  it("enforces the 64 KiB body ceiling before authentication or product reads", async () => {
    const harness = callbackHarness("admin");
    const response = await handleSlackCallback(
      new Request("https://public.example.invalid/integrations/slack", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": "65537",
          "x-slack-request-timestamp": String(now.valueOf() / 1000),
          "x-slack-signature": `v0=${"0".repeat(64)}`,
        },
        body: "x",
      }),
      harness.dependencies,
    );
    expect(response.status).toBe(413);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.queryPosture).not.toHaveBeenCalled();
  });

  it("verifies Teams authentication and service URL before action parsing", async () => {
    const harness = callbackHarness("viewer");
    const activity = teamsActivity({ text: "posture example.invalid" });
    const response = await handleTeamsCallback(teamsRequest(activity), harness.dependencies);
    expect(response.status).toBe(200);
    expect(harness.verifyTeamsToken).toHaveBeenCalledBefore(harness.resolveIdentity);
    expect(harness.queryPosture).toHaveBeenCalledTimes(1);
    expect(harness.teamsReplies).toHaveBeenCalledWith({
      serviceUrl: "https://smba.example.invalid/",
      conversationId: "conversation-test",
      activityId: "activity-test",
      text: "Operation completed.",
    });
  });

  it("strips the verified recipient mention before parsing a Teams channel command", async () => {
    const harness = callbackHarness("viewer");
    const activity = teamsActivity({
      recipient: { id: "bot-test" },
      entities: [
        {
          type: "mention",
          text: "<at>Reporties</at>",
          mentioned: { id: "bot-test", name: "Reporties" },
        },
      ],
      text: "<at>Reporties</at> posture example.invalid",
    });

    const response = await handleTeamsCallback(teamsRequest(activity), harness.dependencies);

    expect(response.status).toBe(200);
    expect(harness.queryPosture).toHaveBeenCalledWith({
      tenantId: "default",
      policyDomain: "example.invalid",
      actor: "operator@example.invalid",
    });
  });

  it("does not strip a Teams mention that targets another participant", async () => {
    const harness = callbackHarness("viewer");
    const activity = teamsActivity({
      recipient: { id: "bot-test" },
      entities: [
        {
          type: "mention",
          text: "<at>Another user</at>",
          mentioned: { id: "another-user", name: "Another user" },
        },
      ],
      text: "<at>Another user</at> posture example.invalid",
    });

    const response = await handleTeamsCallback(teamsRequest(activity), harness.dependencies);

    expect(response.status).toBe(400);
    expect(harness.queryPosture).not.toHaveBeenCalled();
  });

  it("stops a byte-identical Teams replay with a fresh valid JWT before identity lookup", async () => {
    const harness = callbackHarness("viewer");
    harness.reserveCallbackReplay
      .mockResolvedValueOnce({ reserved: true, priorOutcome: null })
      .mockResolvedValueOnce({ reserved: false, priorOutcome: "succeeded" });
    const activity = teamsActivity({ text: "posture example.invalid" });

    expect(
      (
        await handleTeamsCallback(
          teamsRequest(activity, "first-valid-signed-token"),
          harness.dependencies,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handleTeamsCallback(
          teamsRequest(activity, "second-valid-signed-token"),
          harness.dependencies,
        )
      ).status,
    ).toBe(200);

    expect(harness.verifyTeamsToken).toHaveBeenCalledTimes(2);
    expect(harness.resolveIdentity).toHaveBeenCalledTimes(1);
    expect(harness.queryPosture).toHaveBeenCalledTimes(1);
    const firstReplayName = harness.getThreadByName.mock.calls[0]?.[0];
    expect(firstReplayName).toEqual(expect.stringContaining("chat-callback-replay-v1:"));
    expect(harness.getThreadByName.mock.calls[2]?.[0]).toBe(firstReplayName);
  });

  it.each([
    ["posture", "example.invalid", "queryPosture"],
    ["acknowledge", "42", "acknowledgeAlert"],
    ["approve", "01K3C000000000000000000001", "decidePendingChange"],
    ["decline", "01K3C000000000000000000001", "decidePendingChange"],
  ] as const)(
    "dispatches the Slack %s operation through its typed capability",
    async (command, operand, capability) => {
      const harness = callbackHarness("operator");
      const body = new URLSearchParams({
        team_id: "T_TEST",
        user_id: "U_TEST",
        channel_id: "C_TEST",
        command: `/${command}`,
        text: operand,
        trigger_id: `trigger-${command}`,
      }).toString();
      expect(
        (await handleSlackCallback(await signedSlackRequest(body), harness.dependencies)).status,
      ).toBe(200);
      expect(harness[capability]).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["posture", "example.invalid", "queryPosture"],
    ["acknowledge", "42", "acknowledgeAlert"],
    ["approve", "01K3C000000000000000000001", "decidePendingChange"],
    ["decline", "01K3C000000000000000000001", "decidePendingChange"],
  ] as const)(
    "dispatches the Teams %s operation through its typed capability",
    async (command, operand, capability) => {
      const harness = callbackHarness("operator");
      const activity = teamsActivity({ id: `activity-${command}`, text: `${command} ${operand}` });
      expect((await handleTeamsCallback(teamsRequest(activity), harness.dependencies)).status).toBe(
        200,
      );
      expect(harness[capability]).toHaveBeenCalledTimes(1);
    },
  );

  it("records a failed Teams reply as a failed terminal outcome", async () => {
    const harness = callbackHarness("viewer");
    harness.teamsReplies.mockResolvedValueOnce({ status: "unavailable" });

    const response = await handleTeamsCallback(teamsRequest(teamsActivity()), harness.dependencies);

    expect(response.status).toBe(502);
    expect(harness.complete).toHaveBeenCalledWith(expect.any(String), "failed");
    expect(harness.auditEvents).toContainEqual(
      expect.objectContaining({
        outcome: 502,
        pathParams: expect.objectContaining({
          reason: "response-delivery-failed",
          result: "failed",
        }),
      }),
    );
  });

  it("rejects a Teams service URL mismatch before identity or product reads", async () => {
    const harness = callbackHarness("admin");
    const response = await handleTeamsCallback(
      teamsRequest(teamsActivity({ serviceUrl: "https://unexpected.example.invalid/" })),
      harness.dependencies,
    );
    expect(response.status).toBe(401);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.queryPosture).not.toHaveBeenCalled();
    expect(harness.completeCallbackReplay).toHaveBeenCalledWith(expect.any(String), "failed");
  });

  it("rejects a forged Teams JWT before parsing malformed action JSON", async () => {
    const harness = callbackHarness("admin");
    harness.verifyTeamsToken.mockRejectedValueOnce(new Error("forged"));
    const response = await handleTeamsCallback(
      new Request("https://public.example.invalid/integrations/teams", {
        method: "POST",
        headers: { authorization: "Bearer signed-test-token", "content-type": "application/json" },
        body: "this is not JSON",
      }),
      harness.dependencies,
    );
    expect(response.status).toBe(401);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
  });

  it("fails Teams closed when the production installation configuration is absent", async () => {
    const harness = callbackHarness("admin");
    const { teamsAppId: _unset, ...dependencies } = harness.dependencies;
    const response = await handleTeamsCallback(teamsRequest(teamsActivity()), dependencies);
    expect(response.status).toBe(401);
    expect(harness.verifyTeamsToken).not.toHaveBeenCalled();
  });

  it("fails Teams closed before authentication when the visible reply capability is absent", async () => {
    const harness = callbackHarness("admin");
    const { teamsReplies: _unset, ...dependencies } = harness.dependencies;
    const response = await handleTeamsCallback(teamsRequest(teamsActivity()), dependencies);

    expect(response.status).toBe(401);
    expect(harness.verifyTeamsToken).not.toHaveBeenCalled();
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.queryPosture).not.toHaveBeenCalled();
  });

  it("parses a Teams invoke action only after the full channel authentication gate", async () => {
    const harness = callbackHarness("operator");
    const activity = teamsActivity({
      type: "invoke",
      value: { action: "decline_change", changeId: "01K3C000000000000000000001" },
    });
    expect((await handleTeamsCallback(teamsRequest(activity), harness.dependencies)).status).toBe(
      200,
    );
    expect(harness.decidePendingChange).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "decline" }),
    );
  });

  it("rejects over-nested Teams JSON after JWT verification and before product reads", async () => {
    const harness = callbackHarness("admin");
    const nested = `${'{"x":'.repeat(18)}null${"}".repeat(18)}`;
    const response = await handleTeamsCallback(
      new Request("https://public.example.invalid/integrations/teams", {
        method: "POST",
        headers: { authorization: "Bearer signed-test-token", "content-type": "application/json" },
        body: nested,
      }),
      harness.dependencies,
    );
    expect(response.status).toBe(400);
    expect(harness.verifyTeamsToken).toHaveBeenCalledTimes(1);
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
    expect(harness.queryPosture).not.toHaveBeenCalled();
  });
});

async function signedSlackRequest(body: string, timestamp = Math.floor(now.valueOf() / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`)),
  );
  return new Request("https://public.example.invalid/integrations/slack", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": `v0=${[...signature].map((value) => value.toString(16).padStart(2, "0")).join("")}`,
    },
    body,
  });
}

function teamsRequest(activity: Record<string, unknown>, token = "signed-test-token") {
  return new Request("https://public.example.invalid/integrations/teams", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(activity),
  });
}

function teamsActivity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "message",
    id: "activity-test",
    channelId: "msteams",
    serviceUrl: "https://smba.example.invalid/",
    from: { id: "user-test", aadObjectId: "aad-test" },
    conversation: { id: "conversation-test" },
    channelData: { tenant: { id: "tenant-test" } },
    text: "posture example.invalid",
    ...overrides,
  };
}

function callbackHarness(role: "admin" | "operator" | "viewer") {
  const auditEvents: ChatAuditEvent[] = [];
  const resolveIdentity = vi.fn<ChatIdentityCapability["resolve"]>(async () => ({
    tenantId: "default",
    accessEmail: "operator@example.invalid",
    role,
  }));
  const queryPosture = vi.fn(async () => ({ status: "ok" as const }));
  const acknowledgeAlert = vi.fn(async () => ({ status: "ok" as const }));
  const decidePendingChange = vi.fn(async () => ({ status: "ok" as const }));
  const reserve = vi.fn(
    async (): Promise<ChatReplayReservation> => ({
      reserved: true,
      priorOutcome: null,
    }),
  );
  const complete = vi.fn(async () => "succeeded" as const);
  const reserveCallbackReplay = vi.fn(
    async (): Promise<ChatReplayReservation> => ({
      reserved: true,
      priorOutcome: null,
    }),
  );
  const completeCallbackReplay = vi.fn(async () => "succeeded" as const);
  const verifyTeamsToken = vi.fn(async () => ({
    serviceUrl: "https://smba.example.invalid/",
    endorsements: ["msteams"],
  }));
  const securityEvents = vi.fn(async () => undefined);
  const teamsReplies = vi.fn<TeamsReplyCapability["reply"]>(async () => ({ status: "sent" }));
  const getThreadByName = vi.fn((_name: string) => ({
    reserve,
    complete,
    reserveCallbackReplay,
    completeCallbackReplay,
  }));
  const dependencies: ChatCallbackDependencies = {
    now: () => now,
    slackSigningSecret: signingSecret,
    teamsAppId: "app-test",
    teamsJwtAudience: "app-test",
    verifyTeamsToken,
    teamsReplies: { reply: teamsReplies },
    identities: { resolve: resolveIdentity },
    audit: { record: async (event) => void auditEvents.push(event) },
    securityEvents: { record: securityEvents },
    threads: {
      getByName: getThreadByName,
    },
    product: { queryPosture, acknowledgeAlert, decidePendingChange },
  };
  return {
    dependencies,
    auditEvents,
    resolveIdentity,
    queryPosture,
    acknowledgeAlert,
    decidePendingChange,
    reserve,
    complete,
    reserveCallbackReplay,
    completeCallbackReplay,
    verifyTeamsToken,
    securityEvents,
    getThreadByName,
    teamsReplies,
  };
}
