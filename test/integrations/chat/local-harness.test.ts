import type { DatabaseSync } from "node:sqlite";
import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import type {
  ChatAuditEvent,
  ChatCallbackDependencies,
  ChatProductCapabilities,
  ChatReplayReservation,
  ChatTerminalOutcome,
  ChatThreadStateNamespace,
  ChatThreadStateStub,
} from "../../../src/integrations/chat";
import { handleSlackCallback, handleTeamsCallback } from "../../../src/integrations/chat";
import {
  createD1ChatIdentityStore,
  createMappedChatIdentityCapability,
} from "../../../src/integrations/chat/identity";
import { createD1ChatSecurityEventStore } from "../../../src/integrations/chat/security-events";
import { verifyTeamsJwt } from "../../../src/integrations/chat/teams-jwt";
import { databaseThrough, sqliteTenantDatabase } from "./sqlite";

const now = new Date("2026-08-28T12:00:00.000Z");
const slackSecret = "synthetic-slack-signing-secret";
const changeIds = [
  "01K3C000000000000000000001",
  "01K3C000000000000000000002",
  "01K3C000000000000000000003",
  "01K3C000000000000000000004",
] as const;

describe("chat callback local end-to-end harness", () => {
  it("runs every operation on both platforms through real identity, authentication, effects and replay state", async () => {
    const sqlite = databaseThrough("0053_chat_identity.sql");
    try {
      const harness = await localHarness(sqlite);
      const slackRequests = await Promise.all([
        signedSlackRequest(
          new URLSearchParams({
            team_id: "workspace-synthetic",
            user_id: "operator-synthetic",
            channel_id: "channel-synthetic",
            command: "/posture",
            text: "example.invalid",
            trigger_id: "slack-posture-synthetic",
          }).toString(),
        ),
        signedSlackRequest(
          new URLSearchParams({
            team_id: "workspace-synthetic",
            user_id: "operator-synthetic",
            channel_id: "channel-synthetic",
            command: "/acknowledge",
            text: "42",
            trigger_id: "slack-ack-synthetic",
          }).toString(),
        ),
        signedSlackRequest(
          new URLSearchParams({
            team_id: "workspace-synthetic",
            user_id: "operator-synthetic",
            channel_id: "channel-synthetic",
            command: "/approve",
            text: changeIds[0],
            trigger_id: "slack-approve-synthetic",
          }).toString(),
        ),
        signedSlackRequest(
          new URLSearchParams({
            team_id: "workspace-synthetic",
            user_id: "operator-synthetic",
            channel_id: "channel-synthetic",
            command: "/decline",
            text: changeIds[1],
            trigger_id: "slack-decline-synthetic",
          }).toString(),
        ),
      ]);
      const replayRequest = slackRequests[1]?.clone();
      for (const request of slackRequests) {
        await expect(handleSlackCallback(request, harness.dependencies)).resolves.toHaveProperty(
          "status",
          200,
        );
      }

      const teamsToken = await signedTeamsToken(harness.privateKey);
      const teamsActivities = [
        teamsActivity(teamsToken, {
          id: "teams-posture-synthetic",
          text: "posture example.invalid",
        }),
        teamsActivity(teamsToken, { id: "teams-ack-synthetic", text: "acknowledge 43" }),
        teamsActivity(teamsToken, {
          id: "teams-approve-synthetic",
          text: `approve ${changeIds[2]}`,
        }),
        teamsActivity(teamsToken, {
          id: "teams-decline-synthetic",
          text: `decline ${changeIds[3]}`,
        }),
      ];
      for (const request of teamsActivities) {
        await expect(handleTeamsCallback(request, harness.dependencies)).resolves.toHaveProperty(
          "status",
          200,
        );
      }

      expect(harness.effects.queries).toHaveLength(2);
      expect(harness.effects.acknowledgements).toHaveLength(2);
      expect(harness.effects.decisions).toEqual([
        expect.objectContaining({ decision: "approve", changeId: changeIds[0] }),
        expect.objectContaining({ decision: "decline", changeId: changeIds[1] }),
        expect.objectContaining({ decision: "approve", changeId: changeIds[2] }),
        expect.objectContaining({ decision: "decline", changeId: changeIds[3] }),
      ]);
      expect(harness.auditEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor: "chat:slack:workspace-synthetic:operator-synthetic",
            routePath: "/integrations/slack",
            outcome: 200,
          }),
          expect.objectContaining({
            actor: "chat:teams:tenant-synthetic:app-synthetic:aad-synthetic",
            routePath: "/integrations/teams",
            outcome: 200,
          }),
        ]),
      );

      if (replayRequest === undefined) throw new Error("synthetic replay request is missing");
      await expect(
        handleSlackCallback(replayRequest.clone(), harness.dependencies),
      ).resolves.toHaveProperty("status", 200);
      expect(harness.effects.acknowledgements).toHaveLength(2);
      expect(
        sqlite
          .prepare("SELECT event_kind, platform, reason FROM chat_security_event ORDER BY id")
          .all(),
      ).toEqual([]);
      expect(harness.auditEvents).toContainEqual(
        expect.objectContaining({
          actor: "chat-security:unauthenticated",
          routePath: "/integrations/slack",
          pathParams: { reason: "replay" },
        }),
      );
    } finally {
      sqlite.close();
    }
  });

  it("rejects a verified viewer mutation and an unsigned callback without invoking effects", async () => {
    const sqlite = databaseThrough("0053_chat_identity.sql");
    try {
      const harness = await localHarness(sqlite);
      const viewerRequest = await signedSlackRequest(
        new URLSearchParams({
          team_id: "workspace-synthetic",
          user_id: "viewer-synthetic",
          channel_id: "channel-synthetic",
          command: "/approve",
          text: changeIds[0],
          trigger_id: "slack-viewer-synthetic",
        }).toString(),
      );
      await expect(
        handleSlackCallback(viewerRequest, harness.dependencies),
      ).resolves.toHaveProperty("status", 403);

      const unsigned = new Request("https://public.example.invalid/integrations/slack", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "command=%2Fapprove&text=01K3C000000000000000000001",
      });
      await expect(handleSlackCallback(unsigned, harness.dependencies)).resolves.toHaveProperty(
        "status",
        401,
      );
      expect(harness.effects.decisions).toHaveLength(0);
      expect(harness.auditEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor: "chat:slack:workspace-synthetic:viewer-synthetic",
            outcome: 403,
          }),
          expect.objectContaining({
            actor: "chat-security:unauthenticated",
            outcome: 401,
          }),
        ]),
      );
      expect(
        sqlite.prepare("SELECT event_kind, reason FROM chat_security_event ORDER BY id").all(),
      ).toEqual([{ event_kind: "rejection", reason: "role-denied" }]);
    } finally {
      sqlite.close();
    }
  });
});

async function localHarness(sqlite: DatabaseSync) {
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at)
    VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-08-28T00:00:00.000Z');
    INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
    VALUES
      ('tenant-synthetic', 'operator@example.invalid', 'operator', '2026-08-28T00:00:00.000Z', 'admin@example.invalid'),
      ('tenant-synthetic', 'viewer@example.invalid', 'viewer', '2026-08-28T00:00:00.000Z', 'admin@example.invalid');
  `);
  const database = sqliteTenantDatabase(sqlite);
  const mappingStore = createD1ChatIdentityStore(database, { now: () => now });
  await mappingStore.map({
    tenantId: "tenant-synthetic",
    platform: "slack",
    installationId: "workspace-synthetic",
    userId: "operator-synthetic",
    accessEmail: "operator@example.invalid",
    mappedBy: "admin@example.invalid",
    at: "2026-08-28T00:00:00.000Z",
  });
  await mappingStore.map({
    tenantId: "tenant-synthetic",
    platform: "slack",
    installationId: "workspace-synthetic",
    userId: "viewer-synthetic",
    accessEmail: "viewer@example.invalid",
    mappedBy: "admin@example.invalid",
    at: "2026-08-28T00:00:00.000Z",
  });
  await mappingStore.map({
    tenantId: "tenant-synthetic",
    platform: "teams",
    installationId: "tenant-synthetic:app-synthetic",
    userId: "aad-synthetic",
    accessEmail: "operator@example.invalid",
    mappedBy: "admin@example.invalid",
    at: "2026-08-28T00:00:00.000Z",
  });
  const identities = createMappedChatIdentityCapability(mappingStore, {
    async resolve(input) {
      return input.accessEmail === "viewer@example.invalid" ? "viewer" : "operator";
    },
  });
  const auditEvents: ChatAuditEvent[] = [];
  const securityEvents = createD1ChatSecurityEventStore(database);
  const effects = productEffects(changeIds);
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const dependencies: ChatCallbackDependencies = {
    now: () => now,
    slackSigningSecret: slackSecret,
    teamsAppId: "app-synthetic",
    teamsJwtAudience: "app-synthetic",
    verifyTeamsToken: ({ token, audience, now: current }) =>
      verifyTeamsJwt(token, {
        audience,
        now: current,
        resolveKey: async () => ({ key: publicKey, endorsements: ["msteams"] }),
      }),
    teamsReplies: { reply: async () => ({ status: "sent" }) },
    identities,
    audit: { record: async (event) => void auditEvents.push(event) },
    securityEvents,
    threads: localThreads(),
    product: effects.product,
  };
  return { dependencies, effects, auditEvents, privateKey };
}

function productEffects(changeIds: readonly string[]) {
  const alertIds = new Set(["42", "43"]);
  const pending = new Set(changeIds);
  const queries: Array<{ readonly tenantId: string; readonly policyDomain: string }> = [];
  const acknowledgements: Array<{ readonly tenantId: string; readonly alertId: string }> = [];
  const decisions: Array<{
    readonly tenantId: string;
    readonly changeId: string;
    readonly decision: "approve" | "decline";
  }> = [];
  const product: ChatProductCapabilities = {
    async queryPosture(input) {
      queries.push({ tenantId: input.tenantId, policyDomain: input.policyDomain });
      return { status: "ok" };
    },
    async acknowledgeAlert(input) {
      if (!alertIds.delete(input.alertId)) return { status: "not-found" };
      acknowledgements.push({ tenantId: input.tenantId, alertId: input.alertId });
      return { status: "ok" };
    },
    async decidePendingChange(input) {
      if (!pending.delete(input.changeId)) return { status: "not-found" };
      decisions.push({
        tenantId: input.tenantId,
        changeId: input.changeId,
        decision: input.decision,
      });
      return { status: "ok" };
    },
  };
  return { product, queries, acknowledgements, decisions };
}

function localThreads(): ChatThreadStateNamespace {
  const threads = new Map<string, Map<string, ChatTerminalOutcome | null>>();
  return {
    getByName(name): ChatThreadStateStub {
      const state = threads.get(name) ?? new Map<string, ChatTerminalOutcome | null>();
      threads.set(name, state);
      return {
        async reserve(input): Promise<ChatReplayReservation> {
          if (state.has(input.replayKey)) {
            return { reserved: false, priorOutcome: state.get(input.replayKey) ?? null };
          }
          state.set(input.replayKey, null);
          return { reserved: true, priorOutcome: null };
        },
        async reserveCallbackReplay(replayKey): Promise<ChatReplayReservation> {
          if (state.has(replayKey)) {
            return { reserved: false, priorOutcome: state.get(replayKey) ?? null };
          }
          state.set(replayKey, null);
          return { reserved: true, priorOutcome: null };
        },
        async complete(replayKey, outcome): Promise<ChatTerminalOutcome> {
          if (!state.has(replayKey)) throw new Error("local replay state is missing");
          state.set(replayKey, outcome);
          return outcome;
        },
        async completeCallbackReplay(replayKey, outcome): Promise<ChatTerminalOutcome> {
          if (!state.has(replayKey)) throw new Error("local callback replay state is missing");
          state.set(replayKey, outcome);
          return outcome;
        },
      };
    },
  };
}

async function signedSlackRequest(body: string) {
  const timestamp = Math.floor(now.valueOf() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(slackSecret),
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
      "x-slack-signature": `v0=${[...signature]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("")}`,
    },
    body,
  });
}

async function signedTeamsToken(privateKey: CryptoKey) {
  const issuedAt = Math.floor(now.valueOf() / 1000) - 30;
  return new SignJWT({ serviceurl: "https://smba.example.invalid/" })
    .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
    .setIssuer("https://api.botframework.com")
    .setAudience("app-synthetic")
    .setIssuedAt(issuedAt)
    .setNotBefore(issuedAt)
    .setExpirationTime(issuedAt + 300)
    .sign(privateKey);
}

function teamsActivity(token: string, overrides: Record<string, unknown>) {
  return new Request("https://public.example.invalid/integrations/teams", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      type: "message",
      id: "teams-activity-synthetic",
      channelId: "msteams",
      serviceUrl: "https://smba.example.invalid/",
      from: { id: "user-synthetic", aadObjectId: "aad-synthetic" },
      conversation: { id: "conversation-synthetic" },
      channelData: { tenant: { id: "tenant-synthetic" } },
      text: "posture example.invalid",
      ...overrides,
    }),
  });
}
