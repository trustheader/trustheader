import { describe, expect, it, vi } from "vitest";
import {
  pruneBoundedProbeSecurityState,
  readBoundedContainerJson,
} from "../../src/workers/smtp-probe";

describe("smtp-probe worker hardening", () => {
  it("stream-bounds container JSON responses to 64 KiB without reading an oversized stream", async () => {
    let chunksRead = 0;
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    await expect(readBoundedContainerJson(response)).rejects.toThrow(/exceeds the maximum size/u);
    expect(cancelled).toBe(true);
    expect(chunksRead).toBeLessThanOrEqual(5);
  });

  it("parses valid container JSON within the 64 KiB ceiling", async () => {
    const response = new Response(JSON.stringify({ ok: true, tls: "1.3" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(readBoundedContainerJson(response)).resolves.toEqual({ ok: true, tls: "1.3" });
  });

  it("bounds Durable Object nonce and rate pruning to a fixed page budget per invocation", async () => {
    const now = 1_700_000_000_000;
    const deleted: string[][] = [];
    const listCalls: Array<{ prefix?: string; limit?: number; startAfter?: string }> = [];
    const list = vi.fn(
      async (options: { prefix?: string; limit?: number; startAfter?: string }) => {
        listCalls.push(options);
        const page = new Map<string, unknown>();
        const prefix = options.prefix ?? "";
        const limit = options.limit ?? 128;
        const startIndex = options.startAfter
          ? Number(options.startAfter.split(":").at(-1) ?? 0) + 1
          : 0;
        for (let index = startIndex; index < startIndex + limit; index += 1) {
          const key = `${prefix}k:${String(index).padStart(6, "0")}`;
          page.set(key, prefix === "nonce:" ? now - 1000 : { expiresAt: now - 1000 });
        }
        return page;
      },
    );
    const del = vi.fn(async (keys: string | string[]) => {
      deleted.push(Array.isArray(keys) ? keys : [keys]);
      return true;
    });
    const storage = { list, delete: del } as unknown as DurableObjectStorage;

    await pruneBoundedProbeSecurityState(storage, { now, maxPagesPerPrefix: 2, pageSize: 64 });

    expect(listCalls.filter((call) => call.prefix === "nonce:")).toHaveLength(2);
    expect(listCalls.filter((call) => call.prefix === "rate:")).toHaveLength(2);
    expect(deleted.flat()).toHaveLength(256);
  });

  it("paginates bounded pruning across nonce and rate security state", async () => {
    const now = 1_788_393_600_000;
    const values = new Map<string, unknown>();
    for (let index = 0; index < 130; index += 1) {
      values.set(`nonce:${String(index).padStart(3, "0")}`, now - 1);
      values.set(`rate:${String(index).padStart(3, "0")}`, { expiresAt: now - 1 });
    }
    values.set("nonce:current", now + 60_000);
    values.set("rate:current", { expiresAt: now + 60_000 });
    const storage = {
      list: vi.fn((options: DurableObjectListOptions) => {
        const selected = [...values]
          .filter(
            ([key]) =>
              key.startsWith(options.prefix ?? "") &&
              (options.startAfter === undefined || key > options.startAfter),
          )
          .sort(([left], [right]) => left.localeCompare(right))
          .slice(0, options.limit);
        return Promise.resolve(new Map(selected));
      }),
      delete: vi.fn((keys: string[]) => {
        for (const key of keys) values.delete(key);
        return Promise.resolve(keys.length);
      }),
    } as unknown as DurableObjectStorage;

    await pruneBoundedProbeSecurityState(storage, { now });

    expect([...values.keys()].sort()).toEqual(["nonce:current", "rate:current"]);
    expect(storage.list).toHaveBeenCalledTimes(4);
    expect(
      (storage.list as unknown as ReturnType<typeof vi.fn>).mock.calls.every(
        ([options]) => options.limit === 128,
      ),
    ).toBe(true);
    expect(storage.delete).toHaveBeenCalledTimes(4);
  });
});
