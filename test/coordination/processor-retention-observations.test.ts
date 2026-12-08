import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";

import processor from "../../src/workers/processor";

const noon = "0 12 * * *";
const oldestEligibleAt = "2023-01-01T00:00:00.000Z";
const detailCompleted = "report-detail-retention-completed";
const rawCompleted = "pre-resolution-retention-completed";
const detailBacklog = "report-detail-retention-backlog";
const rawBacklog = "pre-resolution-retention-backlog";

async function observe(cron: string, scheduledTime: Date, arrivals: boolean) {
  const measured = new Set<string>();
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          async all() {
            if (!sql.includes("AS eligible_count")) return { results: [] };
            const path = sql.includes("pre_resolution_ingest_archive") ? "raw" : "detail";
            // Synthetic arrivals become eligible after each bounded selection found no work.
            const eligible = arrivals && measured.has(path) ? (path === "raw" ? 2 : 1) : 0;
            measured.add(path);
            return {
              results: [
                {
                  eligible_count: eligible,
                  oldest_received_at: eligible ? oldestEligibleAt : null,
                },
              ],
            };
          },
          async first() {
            return null;
          },
          async run() {
            return { meta: { changes: 0 } };
          },
        };
      },
    },
    ARCHIVE: { list: async () => ({ objects: [], truncated: false }) },
    CACHE: { get: async () => null },
    REFERENCE_DATA: {},
    DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/primary",
    DNS_RESOLVER_SECONDARY: "https://resolver.example.invalid/secondary",
  } as unknown as Cloudflare.ProcessorEnv;
  const records: Record<string, unknown>[] = [];
  function capture(line: unknown) {
    if (typeof line === "string" && line.startsWith("{")) records.push(JSON.parse(line));
  }
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  // Reference refresh is deliberately unavailable, unrelated to the observations under test.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
  const ctx = createExecutionContext();
  const controller = createScheduledController({ cron, scheduledTime });
  try {
    await expect(processor.scheduled(controller, env, ctx)).rejects.toThrow(
      /^Scheduled processor work failed\.$/u,
    );
  } finally {
    await waitOnExecutionContext(ctx);
  }
  return (event: string) => records.filter((record) => record.event === event);
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ["drain", new Date("2026-02-02T12:00:00.000Z"), false],
  ["backlog", new Date("2026-02-03T12:00:00.000Z"), true],
] as const)(
  "keeps the controller cycle on both daily retention observations: %s",
  async (_label, cycle, arrivals) => {
    const events = await observe(noon, cycle, arrivals);
    const summary = {
      scheduledTime: cycle.getTime(),
      eligibleBefore: 0,
      oldestEligibleAt: arrivals ? oldestEligibleAt : null,
      hasMore: false,
      batches: 1,
    };
    const detail = { ...summary, eligibleAfter: arrivals ? 1 : 0, deleted: 0 };
    const raw = { ...summary, eligibleAfter: arrivals ? 2 : 0, rawDeleted: 0, lifecycleDeleted: 0 };
    expect(events(detailCompleted)).toEqual([expect.objectContaining(detail)]);
    expect(events(rawCompleted)).toEqual([expect.objectContaining(raw)]);
    expect(events(detailBacklog)).toEqual(arrivals ? [expect.objectContaining(detail)] : []);
    expect(events(rawBacklog)).toEqual(arrivals ? [expect.objectContaining(raw)] : []);
  },
);

it("does not mark other scheduled retention work as a daily cycle", async () => {
  const events = await observe("0 0 * * *", new Date("2026-02-02T00:00:00.000Z"), true);
  for (const name of [detailCompleted, rawCompleted, detailBacklog, rawBacklog]) {
    const observed = events(name);
    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toHaveProperty("scheduledTime");
  }
});
