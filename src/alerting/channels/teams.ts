import type { AlertDispatchRequest } from "../engine";
import { incidentCopy } from "../incident-copy";
import type { FrozenAlertDigest } from "../maintenance";
import {
  boundedText,
  digestSummary,
  domainLabel,
  notificationTitle,
  severityLabel,
} from "./presentation";

export interface TeamsFact {
  readonly title: string;
  readonly value: string;
}

export interface TeamsAdaptiveCard {
  readonly $schema: "http://adaptivecards.io/schemas/adaptive-card.json";
  readonly type: "AdaptiveCard";
  readonly version: "1.2";
  readonly body: readonly (
    | {
        readonly type: "TextBlock";
        readonly text: string;
        readonly weight?: "Bolder";
        readonly size?: "Medium";
        readonly wrap: true;
      }
    | {
        readonly type: "FactSet";
        readonly facts: readonly TeamsFact[];
      }
  )[];
  readonly actions: readonly {
    readonly type: "Action.OpenUrl";
    readonly title: string;
    readonly url: string;
  }[];
}

/** Payload accepted by the current Teams Workflows webhook trigger. */
export interface TeamsWorkflowPayload {
  readonly type: "message";
  readonly attachments: readonly {
    readonly contentType: "application/vnd.microsoft.card.adaptive";
    readonly contentUrl: null;
    readonly content: TeamsAdaptiveCard;
  }[];
}

export function renderTeamsAlert(
  event: AlertDispatchRequest,
  alertHref: string,
): TeamsWorkflowPayload {
  const copy = incidentCopy(event.eventType, event.detail);
  const severity = severityLabel(event.severity);
  const quietSince = noReportQuietSince(event.eventType, event.detail);
  return workflowCard(
    `TrustHeader ${severity} alert`,
    [
      { title: "Finding", value: copy?.title ?? notificationTitle(event.eventType) },
      ...(copy ? [{ title: "Next step", value: copy.step }] : []),
      { title: "Severity", value: severity },
      { title: "Domain", value: domainLabel(event.policyDomain) },
      ...(quietSince === null ? [] : [{ title: "Quiet since", value: quietSince }]),
    ],
    alertHref,
  );
}

export function renderTeamsDigest(
  digest: FrozenAlertDigest,
  alertHref: string,
): TeamsWorkflowPayload {
  const facts: TeamsFact[] = [
    { title: "Period start", value: boundedText(digest.periodStart, 64) },
    { title: "Period end", value: boundedText(digest.periodEnd, 64) },
    { title: "Summary", value: digestSummary(digest.members.length) },
  ];
  for (const member of digest.members.slice(0, 20)) {
    const quietSince = noReportQuietSince(member.eventType, member.detail);
    facts.push({
      title: domainLabel(member.policyDomain),
      value: `${incidentCopy(member.eventType, member.detail)?.title ?? notificationTitle(member.eventType)} (${severityLabel(member.severity)})${quietSince === null ? "" : ` — quiet since ${quietSince}`}`,
    });
  }
  if (digest.members.length > 20) {
    facts.push({
      title: "Additional alerts",
      value: `${String(digest.members.length - 20)} more in TrustHeader`,
    });
  }
  return workflowCard("TrustHeader daily digest for Microsoft Teams", facts, alertHref);
}

function workflowCard(
  title: string,
  facts: readonly TeamsFact[],
  alertHref: string,
): TeamsWorkflowPayload {
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [
            {
              type: "TextBlock",
              text: title,
              weight: "Bolder",
              size: "Medium",
              wrap: true,
            },
            { type: "FactSet", facts },
          ],
          actions: [
            {
              type: "Action.OpenUrl",
              title: "Open in TrustHeader",
              url: alertHref,
            },
          ],
        },
      },
    ],
  };
}

function noReportQuietSince(eventType: string, detail: string | null): string | null {
  if (eventType !== "no-report") return null;
  if (detail === null || detail.length > 16_384) return "Unavailable";
  try {
    const parsed: unknown = JSON.parse(detail);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return "Unavailable";
    const value = (parsed as Record<string, unknown>).lastQualifyingReceivedAt;
    if (typeof value !== "string") return "Unavailable";
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : "Unavailable";
  } catch {
    return "Unavailable";
  }
}
