import { describe, expect, it, vi } from "vitest";

import {
  isApprovedAlertChannelTarget,
  parseApprovedAlertChannelHosts,
  resolveApprovedAlertChannelHosts,
} from "../../../src/alerting/channels/approval";

describe("alert channel host approval", () => {
  it("requires an exact normalized host for each external channel kind", () => {
    const hosts = parseApprovedAlertChannelHosts('["hooks.example.com"]');
    if (hosts === null) throw new Error("fixture approval hosts are invalid");
    expect(hosts).toEqual(new Set(["hooks.example.com"]));
    expect(isApprovedAlertChannelTarget("webhook", "https://hooks.example.com/alert", hosts)).toBe(
      true,
    );
    expect(
      isApprovedAlertChannelTarget("slack", "https://public-echo.example.com/alert", hosts),
    ).toBe(false);
    expect(isApprovedAlertChannelTarget("email", "operator@example.invalid", hosts)).toBe(true);
  });

  it("rejects malformed Store content instead of falling back to a direct value", async () => {
    const store = { get: vi.fn(() => Promise.resolve('["https://not-a-host.example.com"]')) };

    await expect(
      resolveApprovedAlertChannelHosts({
        ALERT_CHANNEL_APPROVED_HOSTS: '["hooks.example.com"]',
        ALERT_CHANNEL_APPROVED_HOSTS_STORE: store,
      }),
    ).rejects.toMatchObject({
      secretName: "ALERT_CHANNEL_APPROVED_HOSTS",
      secretSource: "store",
      failure: "malformed",
    });
    expect(store.get).toHaveBeenCalledOnce();
  });

  it("rejects malformed and duplicate explicit host sets", () => {
    expect(parseApprovedAlertChannelHosts("not-json")).toBeNull();
    expect(parseApprovedAlertChannelHosts('["hooks.example.com", "hooks.example.com"]')).toBeNull();
    expect(parseApprovedAlertChannelHosts('["hooks.example.com/"]')).toBeNull();
  });
});
