import { defaultFetch } from "../../shared/fetcher";
import type { ChatOperation, ChatProductResult, TeamsReplyCapability } from "./types";

export const MAX_CHAT_RESPONSE_TEXT_BYTES = 1_500;
export const MAX_TEAMS_HTTP_RESPONSE_BYTES = 16 * 1024;
export const TEAMS_BOT_TOKEN_URL =
  "https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token";
export const DEFAULT_TEAMS_SERVICE_HOST_SUFFIXES = [
  "botframework.com",
  "teams.microsoft.com",
  "skype.com",
] as const;
const DEFAULT_TEAMS_SERVICE_EXACT_HOSTS = new Set<string>(["smba.trafficmanager.net"]);
const HOSTNAME_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const TEAMS_BOT_SCOPE = "https://api.botframework.com/.default";
const TEAMS_HTTP_TIMEOUT_MS = 5_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function chatResultText(operation: ChatOperation, result: ChatProductResult): string {
  let text: string;
  if (result.status === "not-found") {
    text = notFoundText(operation);
  } else if (result.status === "unavailable") {
    text = "The operation is temporarily unavailable. Try again later.";
  } else if (result.detail?.kind === "posture") {
    const score = result.detail.score === null ? "score unavailable" : `${result.detail.score}/100`;
    const grade = result.detail.grade === null ? "" : `, grade ${result.detail.grade}`;
    text = `${result.detail.policyDomain}: ${score}${grade}, ${result.detail.outcome}.`;
    if (result.detail.latestAttemptFailedAt !== undefined) {
      text += ` Latest attempt failed at ${result.detail.latestAttemptFailedAt}.`;
      if (result.detail.score !== null && result.detail.finishedAt !== null) {
        text += ` Score from ${result.detail.finishedAt}.`;
      }
    }
  } else if (result.detail?.kind === "alert-acknowledgement") {
    text = result.detail.firstAcknowledgement
      ? `Alert ${result.detail.alertId} acknowledged.`
      : `Alert ${result.detail.alertId} was already acknowledged.`;
  } else if (result.detail?.kind === "pending-change-decision") {
    text = `Pending change ${result.detail.changeId} ${result.detail.decision === "approve" ? "approved" : "declined"}.`;
  } else {
    text = "Operation completed.";
  }
  return boundedUtf8(text, MAX_CHAT_RESPONSE_TEXT_BYTES);
}

export function slackEphemeralResponse(status: number, text: string): Response {
  return new Response(
    JSON.stringify({
      response_type: "ephemeral",
      text: boundedUtf8(text, MAX_CHAT_RESPONSE_TEXT_BYTES),
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

export function createTeamsReplyCapability(input: {
  readonly appId: string;
  readonly getClientSecret: () => Promise<string>;
  readonly fetch?: typeof fetch;
  readonly allowedServiceHostSuffixes?: readonly string[];
}): TeamsReplyCapability {
  const appId = requiredText(input.appId, 256, "Teams app ID");
  const request = input.fetch ?? defaultFetch;
  const allowedSuffixes = [
    ...DEFAULT_TEAMS_SERVICE_HOST_SUFFIXES,
    ...(input.allowedServiceHostSuffixes ?? []).map(normalizedServiceHostSuffix),
  ];
  return {
    async reply(replyInput) {
      try {
        // Validate the Teams Bot Framework serviceUrl against the host
        // allowlist before reading credentials or minting a Bearer token.
        const replyUrl = activityReplyUrl(replyInput, allowedSuffixes);
        const clientSecret = requiredText(
          await input.getClientSecret(),
          8_192,
          "Teams bot client secret",
        );
        const tokenResponse = await request(TEAMS_BOT_TOKEN_URL, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(TEAMS_HTTP_TIMEOUT_MS),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: appId,
            client_secret: clientSecret,
            scope: TEAMS_BOT_SCOPE,
          }),
        });
        if (tokenResponse.status !== 200) {
          await readBoundedResponse(tokenResponse);
          return { status: "unavailable" };
        }
        const token = botAccessToken(await readBoundedResponse(tokenResponse));
        const response = await request(replyUrl, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(TEAMS_HTTP_TIMEOUT_MS),
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            type: "message",
            text: boundedUtf8(replyInput.text, MAX_CHAT_RESPONSE_TEXT_BYTES),
          }),
        });
        await readBoundedResponse(response);
        return { status: response.status >= 200 && response.status < 300 ? "sent" : "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}

function activityReplyUrl(
  input: {
    readonly serviceUrl: string;
    readonly conversationId: string;
    readonly activityId: string;
  },
  allowedSuffixes: readonly string[],
): string {
  const serviceUrl = new URL(input.serviceUrl);
  if (
    serviceUrl.protocol !== "https:" ||
    serviceUrl.port !== "" ||
    serviceUrl.username !== "" ||
    serviceUrl.password !== "" ||
    serviceUrl.search !== "" ||
    serviceUrl.hash !== "" ||
    !isAllowedTeamsServiceHost(serviceUrl.hostname, allowedSuffixes)
  ) {
    throw new Error("Teams service URL is invalid");
  }
  const conversationId = requiredText(input.conversationId, 256, "Teams conversation ID");
  const activityId = requiredText(input.activityId, 256, "Teams activity ID");
  const base = serviceUrl.href.endsWith("/") ? serviceUrl.href : `${serviceUrl.href}/`;
  return new URL(
    `v3/conversations/${encodeURIComponent(conversationId)}/activities/${encodeURIComponent(activityId)}`,
    base,
  ).href;
}

function isAllowedTeamsServiceHost(hostname: string, allowedSuffixes: readonly string[]): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "" || normalized.endsWith(".")) return false;
  if (DEFAULT_TEAMS_SERVICE_EXACT_HOSTS.has(normalized)) return true;
  return allowedSuffixes.some((suffix) => normalized.endsWith(`.${suffix}`));
}

function normalizedServiceHostSuffix(value: string): string {
  const suffix = value.trim().toLowerCase().replace(/^\./u, "");
  const labels = suffix.split(".");
  if (
    suffix.length === 0 ||
    suffix.length > 253 ||
    labels.length < 2 ||
    !labels.every((label) => HOSTNAME_LABEL_PATTERN.test(label))
  ) {
    throw new Error("Teams service host suffix is invalid");
  }
  return suffix;
}

async function readBoundedResponse(response: Response): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/u.test(declared) || Number(declared) > MAX_TEAMS_HTTP_RESPONSE_BYTES)
  ) {
    throw new Error("Teams response is too large");
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_TEAMS_HTTP_RESPONSE_BYTES) throw new Error("Teams response is too large");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function botAccessToken(body: Uint8Array): string {
  const value = JSON.parse(decoder.decode(body)) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Teams token response is invalid");
  }
  const tokenType = Reflect.get(value, "token_type");
  const accessToken = Reflect.get(value, "access_token");
  if (
    tokenType !== "Bearer" ||
    typeof accessToken !== "string" ||
    accessToken.length < 16 ||
    accessToken.length > 8_192 ||
    /\s/u.test(accessToken)
  ) {
    throw new Error("Teams token response is invalid");
  }
  return accessToken;
}

function notFoundText(operation: ChatOperation): string {
  if (operation.kind === "query-posture")
    return `No posture assessment was found for ${operation.policyDomain}.`;
  if (operation.kind === "acknowledge-alert") return `Alert ${operation.alertId} was not found.`;
  return `Pending change ${operation.changeId} was not found.`;
}

function requiredText(value: unknown, maximum: number, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} is invalid`);
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maximum)
    throw new Error(`${label} is invalid`);
  return normalized;
}

function boundedUtf8(value: string, maximum: number): string {
  if (encoder.encode(value).byteLength <= maximum) return value;
  let text = value;
  while (text.length > 0 && encoder.encode(`${text}…`).byteLength > maximum)
    text = text.slice(0, -1);
  return `${text}…`;
}
