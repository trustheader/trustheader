import { describe, expect, it } from "vitest";
import { createD1InboundSignalStore } from "../../../src/features/inbound/signals";

describe("signal event provenance", () => {
  it("writes the trusted channel and event-time quality, never making NULL eligible", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const db = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            statements.push({ sql, values });
            return { run: async () => ({}) };
          },
        };
      },
    };
    const store = createD1InboundSignalStore(db as never);
    const signal = {
      id: "event",
      kind: "not-assessable",
      subjectCorrespondentDomain: "source.invalid",
      evidence: {},
      observedAt: "2026-09-09T00:00:00.000Z",
    };
    await store.save("tenant-a", signal as never, signal.id, "a".repeat(32), "assessable");
    await store.save("tenant-a", signal as never, "legacy", null, "assessable");
    expect(statements[0]?.sql).toContain("receiving_channel_id, quality_status");
    expect(statements[0]?.values.slice(-2)).toEqual(["a".repeat(32), "assessable"]);
    expect(statements[1]?.values.slice(-2)).toEqual([null, "unavailable"]);
  });
});
