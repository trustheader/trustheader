import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { createUsageRequestEvidence } from "../../e2e/usage-request-evidence.mjs";

const usageScreenSelector = '[data-screen="usage"]';

class FakePage extends EventEmitter {
  constructor(ui) {
    super();
    this.ui = ui;
  }

  locator(selector) {
    return new FakeLocator(this, null, selector);
  }
}

class FakeLocator {
  constructor(page, parentSelector, selector) {
    this.page = page;
    this.parentSelector = parentSelector;
    this.selector = selector;
  }

  locator(selector) {
    return new FakeLocator(this.page, this.selector, selector);
  }

  async count() {
    if (this.parentSelector === null) {
      if (this.selector !== usageScreenSelector)
        throw new Error(`Unexpected selector: ${this.selector}`);
      return this.page.ui.exists ? 1 : 0;
    }

    if (this.parentSelector !== usageScreenSelector) {
      throw new Error(`Unexpected parent selector: ${this.parentSelector}`);
    }

    const markers = {
      '[role="status"]': "loading",
      '[role="alert"]': "error",
      "#usage-heading": "heading",
    };
    const marker = markers[this.selector];
    if (marker === undefined) throw new Error(`Unexpected selector: ${this.selector}`);
    return this.page.ui[marker] ? 1 : 0;
  }
}

function request(url, method = "GET", errorText = undefined) {
  return {
    method: () => method,
    url: () => url,
    failure: () => (errorText === undefined ? null : { errorText }),
  };
}

describe("usage request evidence", () => {
  it("captures usage request outcomes and UI state when the heading is absent", async () => {
    const page = new FakePage({ exists: true, loading: true, error: false, heading: false });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const evidence = createUsageRequestEvidence(page);

    try {
      const failedStatusRequest = request(
        "https://redaction-sentinel.invalid/api/v1/usage?private=sentinel",
      );
      page.emit("request", failedStatusRequest);
      page.emit("response", {
        request: () => failedStatusRequest,
        status: () => 503,
      });

      const failedRequest = request(
        "https://redaction-sentinel.invalid/api/v1/usage?private=sentinel",
        "GET",
        "net::ERR_CONNECTION_RESET at https://redaction-sentinel.invalid/private=sentinel",
      );
      page.emit("request", failedRequest);
      page.emit("requestfailed", failedRequest);

      page.emit("request", request("https://redaction-sentinel.invalid/api/v1/domains"));
      page.emit("request", request("https://redaction-sentinel.invalid/api/v1/usage", "POST"));
      page.emit(
        "request",
        request("https://redaction-sentinel.invalid/api/v1/usage?private=pending"),
      );

      await evidence.capture();

      expect(log).toHaveBeenCalledTimes(1);
      const line = log.mock.calls[0][0];
      const prefix = "MSS0437_USAGE_EVIDENCE ";
      expect(line).toMatch(/^MSS0437_USAGE_EVIDENCE /u);
      const payload = JSON.parse(line.slice(prefix.length));
      expect(payload).toMatchObject({
        event: "mss0437-usage-request-evidence",
        screen: { exists: true, loading: true, error: false, heading: false },
      });
      expect(payload.requests).toHaveLength(3);
      expect(payload.requests[0]).toMatchObject({
        method: "GET",
        pathname: "/api/v1/usage",
        startedAtMs: expect.any(Number),
        outcome: "response",
        status: 503,
        elapsedMs: expect.any(Number),
        responseElapsedMs: expect.any(Number),
      });
      expect(payload.requests[1]).toMatchObject({
        method: "GET",
        pathname: "/api/v1/usage",
        startedAtMs: expect.any(Number),
        outcome: "request-failed",
        errorText: "net::ERR_CONNECTION_RESET",
        elapsedMs: expect.any(Number),
        failureElapsedMs: expect.any(Number),
      });
      expect(payload.requests[2]).toMatchObject({
        method: "GET",
        pathname: "/api/v1/usage",
        startedAtMs: expect.any(Number),
        outcome: "pending",
        status: null,
        elapsedMs: expect.any(Number),
      });
      expect(payload.requests[0].elapsedMs).toBeGreaterThanOrEqual(0);
      expect(payload.requests[1].elapsedMs).toBeGreaterThanOrEqual(0);
      expect(line).not.toContain("redaction-sentinel.invalid");
      expect(line).not.toContain("private=sentinel");
      expect(line).not.toContain("private=pending");
      expect(line).not.toContain("at https://");
    } finally {
      evidence.detach();
      log.mockRestore();
    }
  });
});
