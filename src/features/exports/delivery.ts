import type { AlertNotificationIdentity } from "../../alerting/channels";
import { type AlertDeliveryResult, recordedResult } from "../../alerting/delivery-attempt";
import type { AlertDispatchRequest } from "../../alerting/engine";
import { periodicSummaryData } from "./formats";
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
  ): Promise<AlertDeliveryResult>;
}

export function createScheduledExportDelivery(options: {
  readonly channel: ScheduledExportAlertChannel;
  readonly downloadBasePath?: string;
}): ScheduledExportDelivery {
  const downloadBasePath = normalizeDownloadBasePath(options.downloadBasePath);
  return {
    async deliver(tenantId, schedule, period, artifacts, snapshot) {
      const channelId = schedule.emailChannelId;
      if (channelId === null) {
        return {
          outcome: "permanent-failure",
          statusCode: null,
          detail: "Scheduled export email delivery channel is not configured.",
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
        detail: deliveryDetail(schedule, period, artifacts, snapshot, downloadBasePath),
        delivery: "immediate",
        channelIds: [channelId],
        dedupeWindowSeconds: 0,
      };
      const identity: AlertNotificationIdentity = {
        eventId: null,
        notificationId,
      };
      return recordedResult(await options.channel.deliver(channelId, event, identity));
    },
  };
}

function deliveryDetail(
  schedule: ExportSchedule,
  period: ExportPeriod,
  artifacts: readonly StoredExportArtifact[],
  snapshot: Parameters<typeof periodicSummaryData>[0],
  downloadBasePath: string,
): string {
  const orderedArtifacts = [...artifacts].sort((left, right) => {
    if (left.kind === right.kind) return 0;
    if (left.kind === "stakeholder") return -1;
    if (right.kind === "stakeholder") return 1;
    return 0;
  });
  const downloads = orderedArtifacts.map((artifact) => {
    const schedulePart = encodeURIComponent(schedule.scheduleId);
    const artifactPart = encodeURIComponent(artifact.artifactId);
    const label = artifact.kind === "stakeholder" ? "Formatted summary" : artifact.filename;
    return {
      label,
      filename: artifact.filename,
      href: `${downloadBasePath}/${schedulePart}/artifacts/${artifactPart}`,
    };
  });
  return JSON.stringify({
    schema: "scheduled-export-summary-v1",
    periodStart: period.start,
    periodEnd: period.end,
    summary: periodicSummaryData(snapshot),
    downloads,
  });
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
