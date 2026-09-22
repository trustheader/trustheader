import type { JWTPayload } from "jose";
import { describe, expect, it, vi } from "vitest";

import {
  handleReportAuthenticityRequest,
  type ReportAuthenticityOverrideStore,
} from "../../src/api/report-authenticity";
import { AccessTokenMissingError } from "../../src/security/access";
import type { IngestMessage } from "../../src/shared/types";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("report authenticity override API", () => {
  it("rejects an unauthenticated override before storage", async () => {
    const store = overrideStore();
    const response = await handleReportAuthenticityRequest(
      request("PUT", { decision: "exclude", reason: "Fabricated report." }),
      dependencies(store, {
        verifyToken: () => Promise.reject(new AccessTokenMissingError()),
      }),
    );

    expect(response.status).toBe(401);
    expect(store.apply).not.toHaveBeenCalled();
  });

  it("takes tenant and actor only from trusted server context and verified JWT", async () => {
    const store = overrideStore();
    const response = await handleReportAuthenticityRequest(
      request("PUT", { decision: "exclude", reason: "Known test injection." }),
      dependencies(store),
    );

    expect(response.status).toBe(200);
    expect(store.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        reportId: 41,
        decision: "exclude",
        reason: "Known test injection.",
        actor: "operator@example.invalid",
      }),
    );
  });

  it("does not reveal a report belonging to another tenant", async () => {
    const store = overrideStore({ status: "not-found" });
    const response = await handleReportAuthenticityRequest(
      request("PUT", { decision: "include", reason: "Reviewed evidence." }),
      dependencies(store),
    );

    expect(response.status).toBe(404);
  });

  it("returns a retryable conflict when the optimistic disposition guard loses", async () => {
    const response = await handleReportAuthenticityRequest(
      request("PUT", { decision: "include", reason: "Reviewed evidence." }),
      dependencies(overrideStore({ status: "conflict" })),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "invalid-request" },
    });
  });

  it("returns an internal error for an invalid injected current time", async () => {
    const store = overrideStore();
    const response = await handleReportAuthenticityRequest(
      request("PUT", { decision: "include", reason: "Reviewed evidence." }),
      {
        ...dependencies(store),
        now: () => new Date(Number.NaN),
      },
    );

    expect(response.status).toBe(500);
    expect(store.apply).not.toHaveBeenCalled();
  });

  it("returns durable pending replay state when enqueue fails after the atomic write", async () => {
    const replayReference = {
      tenantId: "tenant-a",
      r2Key: ingestMessage().r2Key,
      reportType: "dmarc-aggregate" as const,
    };
    const store = overrideStore({ status: "applied", replayReference });
    const enqueueReplay = vi.fn(() => Promise.reject(new Error("queue down")));
    const response = await handleReportAuthenticityRequest(
      request("PUT", { decision: "include", reason: "Verified manually." }),
      dependencies(store, {}, enqueueReplay),
    );

    expect(response.status).toBe(200);
    expect(store.apply).toHaveBeenCalledBefore(enqueueReplay);
    expect(enqueueReplay).toHaveBeenCalledWith(replayReference);
    expect(await response.json()).toMatchObject({
      status: "ok",
      data: {
        evidence: {
          evidenceRecorded: true,
          authenticity: {
            override: { decision: "include", replayState: "pending" },
          },
        },
      },
    });
  });

  it("clears to the stored default through an append-only clear decision", async () => {
    const store = overrideStore();
    const response = await handleReportAuthenticityRequest(
      new Request("https://app.example.invalid/api/v1/reports/41/authenticity-override", {
        method: "DELETE",
        headers: { "cf-access-jwt-assertion": "token" },
      }),
      dependencies(store),
    );

    expect(response.status).toBe(200);
    expect(store.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "clear",
        actor: "operator@example.invalid",
      }),
    );
  });

  it("clears when workerd represents a bodyless DELETE as a closed stream", async () => {
    const store = overrideStore();
    const response = await handleReportAuthenticityRequest(
      new Request("https://app.example.invalid/api/v1/reports/41/authenticity-override", {
        method: "DELETE",
        headers: { "cf-access-jwt-assertion": "token" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        // @ts-expect-error undici requires duplex for a stream body
        duplex: "half",
      }),
      dependencies(store),
    );

    expect(response.status).toBe(200);
    expect(store.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "clear",
        actor: "operator@example.invalid",
      }),
    );
  });
});

function dependencies(
  store: ReportAuthenticityOverrideStore,
  accessVerification: {
    verifyToken?: () => Promise<JWTPayload>;
  } = {},
  enqueueReplay = vi.fn(() => Promise.resolve()),
) {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken:
        accessVerification.verifyToken ??
        (() => Promise.resolve({ email: "operator@example.invalid" })),
    },
    tenantId: "tenant-a",
    overrides: store,
    enqueueReplay,
    evidence: {
      findReportEvidence: vi.fn(() =>
        Promise.resolve({
          evidenceRecorded: true as const,
          reportId: 41,
          objectKey: "raw/dmarc-aggregate/2026-08-20/report.xml",
          receivedAt: "2026-08-20T00:00:00.000Z",
          rawSize: 512,
          sha256: "a".repeat(64),
          detectedFormat: "dmarc-aggregate" as const,
          schemaGeneration: "rfc9990",
          warnings: [],
          authenticity: {
            envelopeFrom: "receiver.example.invalid",
            spfAligned: null,
            dkimAligned: null,
            assessedAt: "2026-08-20T00:01:00.000Z",
            detail: null,
            provenance: null,
            confidenceScore: 50,
            flagged: true,
            excludedFromAnalyticsByDefault: true,
            reasons: [],
            override: {
              decision: "include" as const,
              reason: "Verified manually.",
              actor: "operator@example.invalid",
              at: "2026-08-20T00:02:00.000Z",
              replayState: "pending" as const,
            },
          },
        }),
      ),
    },
    now: () => new Date("2026-08-20T00:02:00.000Z"),
    idGenerator: () => "override-41",
  };
}

function overrideStore(
  result:
    | { status: "not-found" | "unavailable" | "conflict" }
    | {
        status: "applied";
        replayReference: {
          tenantId: string;
          r2Key: string;
          reportType: IngestMessage["reportTypeHint"];
        } | null;
      } = {
    status: "applied",
    replayReference: null,
  },
) {
  return { apply: vi.fn(() => Promise.resolve(result)) };
}

function request(method: string, body: Record<string, unknown>) {
  return new Request("https://app.example.invalid/api/v1/reports/41/authenticity-override", {
    method,
    headers: {
      "cf-access-jwt-assertion": "token",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function ingestMessage(): IngestMessage {
  return {
    tenantId: "tenant-a",
    r2Key: "raw/dmarc-aggregate/2026-08-20/report.xml",
    reportTypeHint: "dmarc-aggregate",
    envelopeFrom: "bounce@receiver.example.invalid",
    envelopeTo: "token@reports.example.invalid",
    messageId: null,
    receivedAt: "2026-08-20T00:00:00.000Z",
    rawSize: 512,
    sha256: "a".repeat(64),
  };
}
