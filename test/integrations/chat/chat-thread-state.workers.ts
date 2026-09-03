import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import {
  CHAT_STATE_RETENTION_MS,
  type ChatThreadState,
} from "../../../src/coordination/chat-thread-state";

const replayKey = "a".repeat(64);

beforeEach(async () => {
  const stub = thread("reset");
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.deleteAll();
  });
});

describe("ChatThreadState", () => {
  it("reserves authenticated callback replays before an operation is parsed", async () => {
    const stub = thread("callback-preparse-replay");
    await expect(stub.reserveCallbackReplay(replayKey)).resolves.toEqual({
      reserved: true,
      priorOutcome: null,
    });
    await expect(stub.completeCallbackReplay(replayKey, "succeeded")).resolves.toBe("succeeded");
    await expect(stub.reserveCallbackReplay(replayKey)).resolves.toEqual({
      reserved: false,
      priorOutcome: "succeeded",
    });
  });

  it("atomically reserves one replay and returns its terminal outcome to retries", async () => {
    const stub = thread("atomic-reservation");
    const reservations = await Promise.all(
      Array.from({ length: 8 }, () =>
        stub.reserve({
          replayKey,
          operation: "acknowledge-alert",
          opaqueProductId: "42",
          messageReference: "activity-test",
        }),
      ),
    );
    expect(reservations.filter((reservation) => reservation.reserved)).toHaveLength(1);
    await expect(stub.complete(replayKey, "succeeded")).resolves.toBe("succeeded");
    await expect(
      stub.reserve({
        replayKey,
        operation: "acknowledge-alert",
        opaqueProductId: "42",
        messageReference: "activity-test",
      }),
    ).resolves.toEqual({ reserved: false, priorOutcome: "succeeded" });
  });

  it("stores bounded coordination fields with an exact 30-day expiry", async () => {
    const stub = thread("retention-window");
    const before = Date.now();
    await stub.reserve({
      replayKey,
      operation: "query-posture",
      opaqueProductId: null,
      messageReference: "activity-test",
    });
    const after = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<Record<string, SqlStorageValue> & { first_seen_at: number; expires_at: number }>(
          "SELECT first_seen_at, expires_at FROM chat_replay WHERE replay_key = ?",
          replayKey,
        )
        .one();
      expect(row.first_seen_at).toBeGreaterThanOrEqual(before);
      expect(row.first_seen_at).toBeLessThanOrEqual(after);
      expect(row.expires_at - row.first_seen_at).toBe(CHAT_STATE_RETENTION_MS);
    });
  });

  it("deletes expired replay state on its alarm and leaves future state", async () => {
    const stub = thread("alarm-cleanup");
    await stub.reserve({
      replayKey,
      operation: "query-posture",
      opaqueProductId: null,
      messageReference: "expired",
    });
    await stub.reserve({
      replayKey: "b".repeat(64),
      operation: "query-posture",
      opaqueProductId: null,
      messageReference: "retained",
    });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE chat_replay SET expires_at = 0 WHERE replay_key = ?",
        replayKey,
      );
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql
        .exec<Record<string, SqlStorageValue> & { replay_key: string }>(
          "SELECT replay_key FROM chat_replay ORDER BY replay_key",
        )
        .toArray();
      expect(rows).toEqual([{ replay_key: "b".repeat(64) }]);
    });
  });

  it("rejects unbounded or non-digest state", async () => {
    const stub = thread("bounds");
    await expect(
      runInDurableObject(stub, (instance) =>
        (instance as ChatThreadState).reserve({
          replayKey: "attacker-controlled",
          operation: "query-posture",
          opaqueProductId: null,
          messageReference: "activity-test",
        }),
      ),
    ).rejects.toThrow("replay key is invalid");
    await expect(
      runInDurableObject(stub, (instance) =>
        (instance as ChatThreadState).reserve({
          replayKey,
          operation: "query-posture",
          opaqueProductId: null,
          messageReference: "x".repeat(257),
        }),
      ),
    ).rejects.toThrow("message reference is invalid");
  });
});

function thread(name: string) {
  const namespace = env.CHAT_THREAD_STATE;
  if (namespace === undefined) throw new Error("CHAT_THREAD_STATE test binding is unavailable");
  return namespace.getByName(name) as DurableObjectStub<ChatThreadState>;
}
