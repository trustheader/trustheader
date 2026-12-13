import type { AlertDispatchRequest } from "../engine";
import { incidentCopy } from "../incident-copy";
import type { FrozenAlertDigest } from "../maintenance";
import {
  boundedText,
  digestSummary,
  domainLabel,
  escapeSlackText,
  notificationTitle,
  severityLabel,
} from "./presentation";

export interface SlackTextObject {
  readonly type: "plain_text" | "mrkdwn";
  readonly text: string;
}

export interface SlackField {
  readonly type: "mrkdwn";
  readonly text: string;
}

export interface SlackBlock {
  readonly type: "header" | "section" | "actions";
  readonly text?: SlackTextObject;
  readonly fields?: readonly SlackField[];
  readonly elements?: readonly {
    readonly type: "button";
    readonly text: SlackTextObject;
    readonly url: string;
    readonly action_id: string;
  }[];
}

export interface SlackWebhookPayload {
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
}

const SLACK_SECTION_TEXT_LIMIT = 3_000;
const MAX_DIGEST_MEMBERS = 20;

export function renderSlackAlert(
  event: AlertDispatchRequest,
  alertHref: string,
): SlackWebhookPayload {
  const copy = incidentCopy(event.eventType, event.detail);
  const finding = copy?.title ?? notificationTitle(event.eventType);
  const severity = severityLabel(event.severity);
  const domain = domainLabel(event.policyDomain);
  const quietSince = noReportQuietSince(event.eventType, event.detail);
  return {
    text: `TrustHeader Slack alert — ${severity}: ${finding} for ${domain}.${quietSince === null ? "" : ` Quiet since: ${quietSince}.`} Open in TrustHeader: ${alertHref}`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "TrustHeader alert" },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Finding*\n${escapeSlackText(finding)}` },
          { type: "mrkdwn", text: `*Severity*\n${severity}` },
          { type: "mrkdwn", text: `*Domain*\n${escapeSlackText(domain)}` },
          ...(copy
            ? [{ type: "mrkdwn" as const, text: "*Next step*\n" + escapeSlackText(copy.step) }]
            : []),
          ...(quietSince === null
            ? []
            : [{ type: "mrkdwn" as const, text: `*Quiet since*\n${escapeSlackText(quietSince)}` }]),
        ],
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `<${alertHref}|Open in TrustHeader alerts>`,
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open in TrustHeader" },
            url: alertHref,
            action_id: "open-trustheader-alert",
          },
        ],
      },
    ],
  };
}

export function renderSlackDigest(
  digest: FrozenAlertDigest,
  alertHref: string,
): SlackWebhookPayload {
  const lines: string[] = [];
  let included = 0;
  for (const member of digest.members.slice(0, MAX_DIGEST_MEMBERS)) {
    const finding =
      incidentCopy(member.eventType, member.detail)?.title ?? notificationTitle(member.eventType);
    const domain = domainLabel(member.policyDomain);
    const quietSince = noReportQuietSince(member.eventType, member.detail);
    const candidate = `• *${escapeSlackText(domain)}* — ${escapeSlackText(finding)} (${severityLabel(member.severity)})${quietSince === null ? "" : ` — quiet since ${escapeSlackText(quietSince)}`}`;
    const nextIncluded = included + 1;
    const omittedAfterCandidate = digest.members.length - nextIncluded;
    const omittedLine = omittedAfterCandidate > 0 ? omittedDigestLine(omittedAfterCandidate) : null;
    const candidateText = [...lines, candidate, ...(omittedLine ? [omittedLine] : [])].join("\n");
    if (candidateText.length > SLACK_SECTION_TEXT_LIMIT) break;
    lines.push(candidate);
    included = nextIncluded;
  }
  const omitted = digest.members.length - included;
  if (omitted > 0) lines.push(omittedDigestLine(omitted));
  const summary = digestSummary(digest.members.length);
  return {
    text: `TrustHeader Slack daily digest — ${summary}. Open in TrustHeader: ${alertHref}`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "TrustHeader daily alert digest" },
      },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Period start*\n${boundedText(digest.periodStart, 64)}`,
          },
          {
            type: "mrkdwn",
            text: `*Period end*\n${boundedText(digest.periodEnd, 64)}`,
          },
        ],
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: lines.join("\n") || "No alerts." },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open in TrustHeader" },
            url: alertHref,
            action_id: "open-trustheader-alert-digest",
          },
        ],
      },
    ],
  };
}

function omittedDigestLine(count: number): string {
  return count === 1
    ? "• 1 additional alert is in TrustHeader."
    : `• ${String(count)} additional alerts are in TrustHeader.`;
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
