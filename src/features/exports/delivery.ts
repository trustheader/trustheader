import type {
  AlertChannelDeliveryResult,
  AlertNotificationIdentity,
} from "../../alerting/channels";
import type { AlertDispatchRequest } from "../../alerting/engine";
import type {
  ExportPeriod,
  ExportSchedule,
  ScheduledExportDelivery,
  StoredExportArtifact,
} from "./types";
import { scheduledExportNotificationId } from "./types";

/**
 * The scheduled-export path deliberately accepts the existing notification
 * adapter instead of a send_email binding. The root wiring supplies the
 * adapter created by alerting/channels, which owns sender validation,
 * allowlisting and permanent recipient failures.
 */
export interface ScheduledExportAlertChannel {
  deliver(
    channelId: string,
    event: AlertDispatchRequest,
    identity: AlertNotificationIdentity,
  ): Promise<AlertChannelDeliveryResult>;
}

export function createScheduledExportDelivery(options: {
  readonly channel: ScheduledExportAlertChannel;
  readonly downloadBasePath?: string;
}): ScheduledExportDelivery {
  const downloadBasePath = normalizeDownloadBasePath(options.downloadBasePath);
  return {
    async deliver(tenantId, schedule, period, artifacts) {
      const channelId = schedule.emailChannelId;
      if (channelId === null) {
        return {
          outcome: "permanent-failure",
          statusCode: null,
          detail: "Scheduled export email channel is not configured.",
        };
      }
      const notificationId = scheduledExportNotificationId(schedule.scheduleId, period.key);
      const event: AlertDispatchRequest = {
        tenantId,
        ruleId: 1,
        ruleType: "scheduled-export",
        eventKey: null,
        policyDomain: schedule.scope.kind === "policy-domain" ? schedule.scope.policyDomain : null,
        eventType: "scheduled-export",
        severity: "info",
        detail: deliveryDetail(schedule, period, artifacts, downloadBasePath),
        delivery: "immediate",
        channelIds: [channelId],
        dedupeWindowSeconds: 0,
      };
      const identity: AlertNotificationIdentity = {
        eventId: null,
        notificationId,
      };
      return options.channel.deliver(channelId, event, identity);
    },
  };
}

function deliveryDetail(
  schedule: ExportSchedule,
  period: ExportPeriod,
  artifacts: readonly StoredExportArtifact[],
  downloadBasePath: string,
): string {
  const orderedArtifacts = [...artifacts].sort((left, right) => {
    if (left.kind === right.kind) return 0;
    if (left.kind === "stakeholder") return -1;
    if (right.kind === "stakeholder") return 1;
    return 0;
  });
  const links = orderedArtifacts.map((artifact) => {
    const schedulePart = encodeURIComponent(schedule.scheduleId);
    const artifactPart = encodeURIComponent(artifact.artifactId);
    const label = artifact.kind === "stakeholder" ? "Formatted summary" : artifact.filename;
    return `${label}: ${artifact.filename}: ${downloadBasePath}/${schedulePart}/artifacts/${artifactPart}`;
  });
  return [
    `Scheduled export for ${period.start} through ${period.end}.`,
    links.length === 0 ? "No artifacts were generated." : `Downloads: ${links.join(", ")}`,
  ].join(" ");
}

function normalizeDownloadBasePath(value: string | undefined): string {
  const path = value?.trim() ?? "/api/v1/scheduled-exports";
  if (path.startsWith("/")) {
    if (path.endsWith("/") || path.includes("?") || path.includes("#")) {
      throw new Error("scheduled export download base path is invalid");
    }
    return path;
  }
  let url: URL;
  try {
    url = new URL(path);
  } catch {
    throw new Error("scheduled export download base path is invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname === "/" ||
    url.pathname.endsWith("/")
  ) {
    throw new Error("scheduled export download base path is invalid");
  }
  return url.toString();
}
