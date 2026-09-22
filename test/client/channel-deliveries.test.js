import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { WebhookDeliveryLog } from "../../src/client/alerts.jsx";

describe("webhook delivery log", () => {
  it("renders attempt chains, terminal state, retry schedule, and masks without secret values", () => {
    const markup = renderToStaticMarkup(
      createElement(WebhookDeliveryLog, {
        snapshot: {
          retryScheduleSeconds: [0, 5, 10],
          channels: [
            {
              channelId: "primary",
              kind: "webhook",
              headers: [{ name: "authorization", maskedValue: "••••••••" }],
              deliveries: [
                {
                  idempotencyKey: "event:41:channel:primary",
                  state: "exhausted",
                  attempts: [
                    {
                      attemptId: "attempt-1",
                      attemptNumber: 1,
                      at: "2026-08-24T20:00:00.000Z",
                      outcome: "retryable-failure",
                      statusCode: 503,
                      detail: "Channel returned HTTP 503.",
                    },
                    {
                      attemptId: "attempt-3",
                      attemptNumber: 3,
                      at: "2026-08-24T20:00:15.000Z",
                      outcome: "retryable-failure",
                      statusCode: 503,
                      detail: "Channel returned HTTP 503.",
                    },
                  ],
                },
              ],
            },
          ],
        },
        error: undefined,
        onReplaceHeaders: () => {},
      }),
    );

    expect(markup).toContain("Webhook delivery log");
    expect(markup).toContain("Immediate, then after 5s and 10s; three attempts maximum.");
    expect(markup).toContain("event:41:channel:primary");
    expect(markup).toContain("exhausted");
    expect(markup).toContain("Attempt 3");
    expect(markup).toContain("503");
    expect(markup).toContain("authorization");
    expect(markup).toContain("••••••••");
    expect(markup).not.toContain("test-only-secret");
  });
});
