import { describe, expect, it, vi } from "vitest";

import { readBoundedBytes, readBoundedResponseText } from "../../src/shared/bounded-response";

describe("readBoundedBytes", () => {
  it("joins the chunks of a stream that ends exactly at the limit", async () => {
    const stream = streamOf([1, 2], [], [3]);

    await expect(readBoundedBytes(stream, 3)).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(stream.locked).toBe(false);
  });

  it("returns no bytes for an empty stream", async () => {
    await expect(readBoundedBytes(streamOf(), 0)).resolves.toEqual(new Uint8Array());
  });

  it("stops one byte past the limit, then cancels and unlocks the stream", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });

    await expect(readBoundedBytes(stream, 3)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("still reports the limit when the source fails to cancel", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2));
      },
      cancel() {
        throw new Error("synthetic cancel failure");
      },
    });

    await expect(readBoundedBytes(stream, 1)).resolves.toBeNull();
    expect(stream.locked).toBe(false);
  });

  it("rejects with the stream's own failure and unlocks it", async () => {
    const failure = new Error("synthetic connection loss");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      pull(controller) {
        controller.error(failure);
      },
    });

    await expect(readBoundedBytes(stream, 10)).rejects.toBe(failure);
    expect(stream.locked).toBe(false);
  });

  it("rejects a chunk whose size cannot be counted and cancels the stream", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue("text");
      },
      cancel,
    });

    await expect(readBoundedBytes(stream, 10)).rejects.toThrow("non-binary");
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses %s as a limit",
    async (limit) => {
      await expect(readBoundedBytes(streamOf([1]), limit)).rejects.toThrow("ceiling is invalid");
    },
  );
});

describe("readBoundedResponseText", () => {
  it("reports the caller's message for a declared or an actual overflow", async () => {
    const declared = new Response("ok", { headers: { "content-length": "9" } });
    const actual = new Response(streamOf([97, 98], [99]), { headers: { "content-length": "1" } });

    await expect(readBoundedResponseText(declared, 2, "too large")).rejects.toThrow("too large");
    await expect(readBoundedResponseText(actual, 2, "too large")).rejects.toThrow("too large");
  });

  it("decodes a body within the limit and treats a missing body as empty", async () => {
    await expect(readBoundedResponseText(new Response("café"), 5, "too large")).resolves.toBe(
      "café",
    );
    await expect(readBoundedResponseText(new Response(null), 5, "too large")).resolves.toBe("");
  });
});

function streamOf(...chunks: readonly number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}
