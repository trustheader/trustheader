import { describe, expect, it } from "vitest";

import {
  inboundChannelLabel,
  loadInboundChannelLabels,
} from "../../src/client/inbound-channel-labels.js";

describe("receiving channel names", () => {
  it("uses the exact channel join, distinguishes duplicate names and never returns addresses", async () => {
    const [first, second, third, absent] = ["a", "b", "c", "d"].map((part) => part.repeat(32));
    const channels = [first, second, third].map((channelId) => ({
      channelId,
      providerPath: "google-workspace",
      address: "private-capability@example.invalid",
    }));
    const labels = await loadInboundChannelLabels(async (path, options) => {
      expect(path).toBe("/api/v1/inbound/setup");
      expect(options.method).toBeUndefined();
      return Response.json({
        status: "ok",
        data: {
          channels,
          receivingRoutes: [
            { channelId: second, receivingDomain: "mailbox.invalid" },
            { channelId: absent, receivingDomain: "removed.invalid" },
            { channelId: first, receivingDomain: "mailbox.invalid" },
          ],
        },
      });
    });

    const directory = { status: "ready", labels };
    expect(inboundChannelLabel(first, directory)).toBe(
      "Google Workspace dual delivery - mailbox.invalid (1)",
    );
    expect(inboundChannelLabel(second, directory)).toBe(
      "Google Workspace dual delivery - mailbox.invalid (2)",
    );
    expect(inboundChannelLabel(third, directory)).toBe("Google Workspace dual delivery");
    expect(inboundChannelLabel(absent, directory)).toBe("Receiving channel not in current setup");
    expect(inboundChannelLabel(null, directory)).toBe("unattributed");
    expect(inboundChannelLabel(first, { status: "unavailable" })).toBe(
      "Receiving channel name unavailable",
    );
  });

  it("does not treat a failed setup read as an empty directory", async () => {
    await expect(
      loadInboundChannelLabels(async () => new Response(null, { status: 503 })),
    ).rejects.toThrow("Receiving channel names are unavailable.");
  });
});
