import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InboundCaptureWindowState,
  loadInboundCaptureWindow,
  openInboundCaptureWindow,
  scheduleInboundCaptureWindowRefresh,
} from "../../src/client/inbound-capture.jsx";

const activeWindow = {
  state: "active",
  openedAt: "2026-09-08T12:00:00.000Z",
  expiresAt: "2026-09-08T12:01:00.000Z",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("inbound capture window refresh", () => {
  it("refetches at expiry, accepts the server-null state, and renders the open action", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:00:00.000Z"));
    const request = vi.fn(async (_path, init) => {
      expect(init?.method).toBeUndefined();
      return Response.json({ status: "ok", data: { window: null } });
    });
    const updates = [];
    const dispose = scheduleInboundCaptureWindowRefresh(
      activeWindow,
      request,
      (window) => updates.push({ status: "ready", window }),
      (error) => updates.push({ status: "error", error }),
    );

    await vi.advanceTimersByTimeAsync(59_999);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(request).toHaveBeenCalledOnce();
    expect(updates).toEqual([{ status: "ready", window: null }]);
    const markup = renderToStaticMarkup(
      createElement(InboundCaptureWindowState, {
        state: updates[0],
        durationSeconds: 300,
        onDurationChange: vi.fn(),
        onOpen: vi.fn(),
        busy: false,
      }),
    );
    expect(markup).toContain("Open capture window");
    expect(markup).not.toContain("Active until");
    dispose();
  });

  it("cleans up the expiry request and ignores a late response after unmount", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:00:00.000Z"));
    const pending = deferred();
    const request = vi.fn(() => pending.promise);
    const update = vi.fn();
    const dispose = scheduleInboundCaptureWindowRefresh(activeWindow, request, update, update);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledOnce();
    dispose();
    pending.resolve(Response.json({ status: "ok", data: { window: null } }));
    await Promise.resolve();
    await Promise.resolve();

    expect(update).not.toHaveBeenCalled();
  });

  it("waits one second before retrying when the server expiry is already past", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:02:00.000Z"));
    const request = vi.fn(async () =>
      Response.json({ status: "ok", data: { window: activeWindow } }),
    );
    const dispose = scheduleInboundCaptureWindowRefresh(activeWindow, request, vi.fn(), vi.fn());

    await vi.advanceTimersByTimeAsync(999);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledOnce();
    dispose();
  });
});

describe("inbound capture window response helpers", () => {
  it("accepts only a 200 active POST or a 409 conflict", async () => {
    await expect(requestWith(Response.json({ status: "ok", data: activeWindow }))).resolves.toEqual(
      activeWindow,
    );
    await expect(
      openInboundCaptureWindow(async () =>
        Response.json({ status: "ok", data: { state: "conflict" } }, { status: 409 }),
      ),
    ).resolves.toEqual({ state: "conflict" });

    for (const response of [
      Response.json({ status: "ok", data: activeWindow }, { status: 201 }),
      Response.json({ status: "ok", data: { window: null } }, { status: 200 }),
      Response.json(
        {
          status: "ok",
          data: { ...activeWindow, expiresAt: "not-a-date" },
        },
        { status: 200 },
      ),
      Response.json({ status: "ok", data: activeWindow }, { status: 409 }),
      Response.json({ status: "ok", data: { state: "conflict" } }, { status: 500 }),
    ]) {
      await expect(openInboundCaptureWindow(async () => response)).rejects.toThrow();
    }
  });

  it("rejects a non-ok 200 response instead of treating it as an active window", async () => {
    const response = {
      ok: false,
      status: 200,
      json: async () => ({ status: "ok", data: activeWindow }),
    };

    await expect(openInboundCaptureWindow(async () => response)).rejects.toThrow();
  });

  it("requires a 200 GET and parseable active dates", async () => {
    await expect(
      loadInboundCaptureWindow(async () =>
        Response.json(
          {
            status: "ok",
            data: { window: { ...activeWindow, openedAt: "not-a-date" } },
          },
          { status: 200 },
        ),
      ),
    ).rejects.toThrow();
    await expect(
      loadInboundCaptureWindow(async () =>
        Response.json({ status: "ok", data: { window: null } }, { status: 201 }),
      ),
    ).rejects.toThrow();
  });

  it("offers a read-only retry for a failed status read, not an open failure", () => {
    const retryable = renderToStaticMarkup(
      createElement(InboundCaptureWindowState, {
        state: { status: "error", detail: "Synthetic read failed.", retryable: true },
        durationSeconds: 300,
        onDurationChange: vi.fn(),
        onOpen: vi.fn(),
        onRetry: vi.fn(),
        busy: false,
      }),
    );
    const mutationFailure = renderToStaticMarkup(
      createElement(InboundCaptureWindowState, {
        state: { status: "error", detail: "Synthetic open failed.", retryable: false },
        durationSeconds: 300,
        onDurationChange: vi.fn(),
        onOpen: vi.fn(),
        onRetry: vi.fn(),
        busy: false,
      }),
    );

    expect(retryable).toContain('aria-label="Try again to load capture status"');
    expect(mutationFailure).not.toContain("Try again to load capture status");
  });
});

function requestWith(response) {
  return openInboundCaptureWindow(async () => response);
}

function deferred() {
  let resolve;
  const promise = new Promise((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}
