import { useMemo } from "react";

import { requestData, useLoad } from "./surface-shared.jsx";

const providers = new Map([
  ["google-workspace", "Google Workspace dual delivery"],
  ["microsoft-365", "Microsoft 365 journal"],
]);

export async function loadInboundChannelLabels(request, signal = undefined) {
  const data = await requestData("/api/v1/inbound/setup", {
    request,
    signal,
    validate: (setup) => Array.isArray(setup?.channels) && Array.isArray(setup.receivingRoutes),
    fallbackError: "Receiving channel names are unavailable.",
  });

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
  const names = useLoad(
    useMemo(
      () => (needed ? (signal) => loadInboundChannelLabels(request, signal) : null),
      [request, needed],
    ),
  );
  if (names.status === "idle") return null;
  if (names.status === "ready") return { status: "ready", labels: names.data };
  return { status: names.status === "error" ? "unavailable" : "loading" };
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
