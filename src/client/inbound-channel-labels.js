import { useEffect, useState } from "react";

const providers = new Map([
  ["google-workspace", "Google Workspace dual delivery"],
  ["microsoft-365", "Microsoft 365 journal"],
]);

export async function loadInboundChannelLabels(request) {
  const response = await request("/api/v1/inbound/setup", {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error("Receiving channel names are unavailable.");
  const body = await response.json();
  const data = body?.status === "ok" ? body.data : null;
  if (!Array.isArray(data?.channels) || !Array.isArray(data.receivingRoutes)) {
    throw new Error("Receiving channel names are unavailable.");
  }

  // The setup payload includes routing capabilities. Project only the exact ID and display label.
  const domains = new Map();
  for (const route of data.receivingRoutes) {
    if (typeof route?.channelId !== "string" || typeof route.receivingDomain !== "string") {
      throw new Error("Receiving channel names are unavailable.");
    }
    domains.set(route.channelId, route.receivingDomain);
  }
  const labels = new Map();
  const totals = new Map();
  for (const channel of data.channels) {
    const provider = providers.get(channel?.providerPath);
    if (typeof channel?.channelId !== "string" || !provider || labels.has(channel.channelId)) {
      throw new Error("Receiving channel names are unavailable.");
    }
    const domain = domains.get(channel.channelId);
    const label = domain ? `${provider} - ${domain}` : provider;
    labels.set(channel.channelId, label);
    totals.set(label, (totals.get(label) ?? 0) + 1);
  }
  const seen = new Map();
  for (const [id, label] of labels) {
    if (totals.get(label) > 1) {
      const ordinal = (seen.get(label) ?? 0) + 1;
      seen.set(label, ordinal);
      labels.set(id, `${label} (${ordinal})`);
    }
  }
  return labels;
}

export function useInboundChannelLabels(request, needed) {
  const [directory, setDirectory] = useState(null);
  useEffect(() => {
    if (!needed) return;
    let active = true;
    setDirectory({ status: "loading" });
    void loadInboundChannelLabels(request).then(
      (labels) => {
        if (active) setDirectory({ status: "ready", labels });
      },
      () => {
        if (active) setDirectory({ status: "unavailable" });
      },
    );
    return () => {
      active = false;
    };
  }, [request, needed]);
  return directory;
}

export function inboundChannelLabel(channelId, directory) {
  if (channelId == null) return "unattributed";
  if (directory?.status === "ready") {
    return directory.labels.get(channelId) ?? "Receiving channel not in current setup";
  }
  return directory?.status === "loading"
    ? "Loading receiving channel name"
    : "Receiving channel name unavailable";
}
