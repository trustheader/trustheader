import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { InboundAdmissionState } from "../../../src/ingest/inbound/admission-state";

const receivedAt = "2026-09-07T12:00:00.000Z";
const dayLater = "2026-09-08T12:00:00.000Z";
const dominant = key("a");
const smallOne = key("b");
const smallTwo = key("c");
const smallThree = key("d");

describe("wave 48 inbound admission fairness Durable Object", () => {
  it("reserves several daily message places for new correspondent keys when one key is dominant", async () => {
    const admission = stub("wave48-message-fairness");
    const limits = dailyLimits(100);

    for (let count = 0; count < 90; count += 1) {
      await expect(reserve(admission, dominant, 1, receivedAt, limits)).resolves.toMatchObject({
        decision: "admit",
      });
    }

    await expect(reserve(admission, dominant, 1, receivedAt, limits)).resolves.toMatchObject({
      decision: "reject",
      reason: "fairness-reserved",
      bound: "cardinality",
      consumingCorrespondentKey: dominant,
      dailyBudget: {
        messages: { used: 90, limit: 100, remaining: 10 },
        bytes: { used: 90, limit: 100 * 256 * 1024, remaining: 100 * 256 * 1024 - 90 },
      },
    });
    await runInDurableObject(admission, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ correspondent_key: string; messages: number; bytes: number }>(
          `SELECT correspondent_key, messages, bytes
           FROM inbound_admission_correspondent_window
           WHERE kind = 'daily' ORDER BY correspondent_key`,
        )
        .toArray();
      expect(rows).toEqual([{ correspondent_key: dominant, messages: 90, bytes: 90 }]);
    });
    for (const correspondentKey of [smallOne, smallTwo, smallThree]) {
      await expect(
        reserve(admission, correspondentKey, 1, receivedAt, limits),
      ).resolves.toMatchObject({
        decision: "admit",
      });
    }
  });

  it("reserves the matching byte capacity, rather than only message slots", async () => {
    const admission = stub("wave48-byte-fairness");
    const limits = dailyLimits(100);
    const dominantBytes = 10 * 256 * 1024;

    for (let count = 0; count < 9; count += 1) {
      await expect(
        reserve(admission, dominant, dominantBytes, receivedAt, limits),
      ).resolves.toMatchObject({
        decision: "admit",
      });
    }

    await expect(reserve(admission, dominant, 1, receivedAt, limits)).resolves.toMatchObject({
      decision: "reject",
      reason: "fairness-reserved",
      bound: "quota",
      consumingCorrespondentKey: dominant,
      dailyBudget: {
        messages: { used: 9, limit: 100, remaining: 91 },
        bytes: {
          used: 9 * dominantBytes,
          limit: 100 * 256 * 1024,
          remaining: 10 * 256 * 1024,
        },
      },
    });
    await expect(reserve(admission, smallOne, 1, receivedAt, limits)).resolves.toMatchObject({
      decision: "admit",
    });
  });

  it("resets novelty and usage windows at UTC-day rollover, so a limited correspondent is not permanent-starved", async () => {
    const admission = stub("wave48-rollover");
    const limits = dailyLimits(10);

    for (let count = 0; count < 9; count += 1) {
      await expect(reserve(admission, dominant, 1, receivedAt, limits)).resolves.toMatchObject({
        decision: "admit",
      });
    }
    await expect(reserve(admission, dominant, 1, receivedAt, limits)).resolves.toMatchObject({
      decision: "reject",
      reason: "fairness-reserved",
      bound: "cardinality",
      consumingCorrespondentKey: dominant,
    });
    await expect(reserve(admission, dominant, 1, dayLater, limits)).resolves.toMatchObject({
      decision: "admit",
    });
  });
});

function dailyLimits(tenantCardinalityMessagesPerDay: number) {
  return {
    tenantQuotaBytesPerDay: tenantCardinalityMessagesPerDay * 256 * 1024,
    tenantRateMessagesPerMinute: 1_000,
    tenantCardinalityMessagesPerDay,
    noveltyReserveBytesPerDay: Math.max(
      256 * 1024,
      Math.floor(tenantCardinalityMessagesPerDay / 10) * 256 * 1024,
    ),
    noveltyReserveMessagesPerDay: Math.max(1, Math.floor(tenantCardinalityMessagesPerDay / 10)),
  };
}

function stub(name: string): DurableObjectStub<InboundAdmissionState> {
  return (env as unknown as TestEnvironment).INBOUND_ADMISSION_STATE.getByName(name);
}

function reserve(
  admission: DurableObjectStub<InboundAdmissionState>,
  correspondentKey: string,
  rawSize: number,
  at: string,
  limits = dailyLimits(100),
) {
  return admission.reserve({
    tenantId: "tenant-wave48",
    correspondentKey,
    rawSize,
    receivedAt: at,
    limits,
  });
}

function key(value: string): string {
  return `inbound-admission-v1:${value.repeat(64)}`;
}

interface TestEnvironment {
  readonly INBOUND_ADMISSION_STATE: DurableObjectNamespace<InboundAdmissionState>;
}
