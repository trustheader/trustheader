import { describe, expect, it } from "vitest";

import {
  WEBHOOK_RETRY_DELAYS_MS,
  deliveryIdempotencyKey,
  maskedCustomHeaders,
  normalizeCustomHeaders,
  webhookRequestHeaders,
} from "../../../src/alerting/channels/webhook-delivery";

describe("mature webhook delivery contracts", () => {
  it("keeps one idempotency key across every retry in an event or digest chain", () => {
    expect(deliveryIdempotencyKey({ eventId: 41, channelId: "primary" })).toBe(
      "event:41:channel:primary",
    );
    expect(deliveryIdempotencyKey({ eventId: 41, channelId: "primary" })).toBe(
      "event:41:channel:primary",
    );
    expect(deliveryIdempotencyKey({ digestId: "digest-7", channelId: "primary" })).toBe(
      "digest:digest-7:channel:primary",
    );
  });

  it("pins the existing bounded alarm retry schedule rather than adding inline retries", () => {
    expect(WEBHOOK_RETRY_DELAYS_MS).toEqual([0, 5_000, 10_000]);
  });

  it("adds the stable key and custom headers without allowing reserved-header overrides", () => {
    const headers = webhookRequestHeaders({
      idempotencyKey: "event:41:channel:primary",
      signature: "sha256=test-only",
      customHeaders: normalizeCustomHeaders([
        { name: "Authorization", value: "Bearer test-only-value" },
        { name: "X-Runbook", value: "test-only-runbook" },
      ]),
    });

    expect(headers.get("idempotency-key")).toBe("event:41:channel:primary");
    expect(headers.get("x-trustheader-signature")).toBe("sha256=test-only");
    expect(headers.get("authorization")).toBe("Bearer test-only-value");
    expect(headers.get("x-runbook")).toBe("test-only-runbook");
    expect(() =>
      normalizeCustomHeaders([{ name: "Idempotency-Key", value: "operator-override" }]),
    ).toThrow(/reserved/iu);
  });

  it("never returns a stored custom-header value to the presentation layer", () => {
    const stored = normalizeCustomHeaders([
      { name: "Authorization", value: "Bearer test-only-value" },
      { name: "X-Runbook", value: "test-only-runbook" },
    ]);

    expect(maskedCustomHeaders(stored)).toEqual([
      { name: "authorization", maskedValue: "••••••••" },
      { name: "x-runbook", maskedValue: "••••••••" },
    ]);
    expect(JSON.stringify(maskedCustomHeaders(stored))).not.toContain("test-only");
  });
});
