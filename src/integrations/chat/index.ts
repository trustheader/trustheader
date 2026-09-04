import type { AccessRole } from "../../security/roles";
import {
  boundedString,
  ChatInputError,
  decodeBody,
  exactContentType,
  parseBoundedJson,
  readBoundedBody,
  record,
} from "./bounds";
import { hmacSha256Hex, sha256Hex, timingSafeHexEqual, versionedDigest } from "./crypto";
import { chatResultText, slackEphemeralResponse } from "./responses";
import { createBotConnectorTokenVerifier } from "./teams-jwt";
import type {
  ChatAuditEvent,
  ChatCallbackDependencies,
  ChatIdentityResolution,
  ChatOperation,
  ChatPlatform,
  ChatProductResult,
  ChatSecurityEvent,
  ChatTerminalOutcome,
  ChatThreadStateStub,
} from "./types";

export {
  createD1ChatIdentityCapability,
  createD1ChatIdentityStore,
  createMappedChatIdentityCapability,
} from "./identity";
export { pendingChangeDecisionCapability } from "./pending-changes";
export {
  chatResultText,
  createTeamsReplyCapability,
  MAX_CHAT_RESPONSE_TEXT_BYTES,
  MAX_TEAMS_HTTP_RESPONSE_BYTES,
  slackEphemeralResponse,
  TEAMS_BOT_TOKEN_URL,
} from "./responses";
export {
  CHAT_REJECTION_RETENTION_DAYS,
  CHAT_REJECTION_RETENTION_MS,
  chatSecurityEventExpiry,
  createD1ChatSecurityEventStore,
  MAX_CHAT_SECURITY_EVENT_DELETES_PER_RUN,
} from "./security-events";

export type {
  ChatAuditEvent,
  ChatAuditRecorder,
  ChatCallbackDependencies,
  ChatIdentityCapability,
  ChatIdentityResolution,
  ChatOperation,
  ChatProductCapabilities,
  ChatProductDetail,
  ChatProductResult,
  ChatReplayReservation,
  ChatSecurityEvent,
  ChatSecurityEventKind,
  ChatSecurityEventRecorder,
  ChatTerminalOutcome,
  ChatThreadStateNamespace,
  ChatThreadStateStub,
  TeamsReplyCapability,
  TeamsTokenVerifier,
  VerifiedTeamsToken,
} from "./types";

const encoder = new TextEncoder();
const SLACK_WINDOW_SECONDS = 300;
const defaultTeamsVerifier = createBotConnectorTokenVerifier();
const routes = {
  slack: "/integrations/slack",
  teams: "/integrations/teams",
} as const;

interface VerifiedEnvelope {
  readonly platform: ChatPlatform;
  readonly installationId: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly messageReference: string;
  readonly replayKey: string;
  readonly operation: ChatOperation;
  readonly serviceUrl: string | null;
  readonly activityId: string | null;
}

interface CallbackReplay {
  readonly platform: ChatPlatform;
  readonly key: string;
  readonly state: ChatThreadStateStub;
  readonly reserved: boolean;
  readonly priorOutcome: ChatTerminalOutcome | null;
}

export async function handleSlackCallback(
  request: Request,
  dependencies: ChatCallbackDependencies,
): Promise<Response> {
  const now = dependencies.now?.() ?? new Date();
  const routePath = routes.slack;
  let callbackReplay: CallbackReplay | null = null;
  try {
    preflight(request, routePath, "application/x-www-form-urlencoded");
    const secret = dependencies.slackSigningSecret?.trim();
    if (secret === undefined || secret === "") {
      return reject(dependencies, "slack", routePath, now, 401, "configuration-absent");
    }
    const timestampHeader = singleHeader(request.headers.get("x-slack-request-timestamp"));
    const signatureHeader = singleHeader(request.headers.get("x-slack-signature"));
    if (
      timestampHeader === null ||
      signatureHeader === null ||
      !/^(?:0|[1-9]\d*)$/u.test(timestampHeader) ||
      !/^v0=[0-9a-f]{64}$/u.test(signatureHeader)
    ) {
      return reject(dependencies, "slack", routePath, now, 401, "authentication-malformed");
    }
    const timestamp = Number(timestampHeader);
    if (
      !Number.isSafeInteger(timestamp) ||
      Math.abs(Math.floor(now.valueOf() / 1000) - timestamp) > SLACK_WINDOW_SECONDS
    ) {
      return reject(dependencies, "slack", routePath, now, 401, "authentication-stale");
    }
    const body = await readBoundedBody(request);
    const expected = await hmacSha256Hex(secret, [encoder.encode(`v0:${timestampHeader}:`), body]);
    if (!(await timingSafeHexEqual(expected, signatureHeader.slice(3)))) {
      return reject(dependencies, "slack", routePath, now, 401, "authentication-forged");
    }
    const replayKey = await slackReplayKey(body, timestampHeader, signatureHeader);
    callbackReplay = await reserveCallbackReplay(dependencies, "slack", replayKey);
    if (!callbackReplay.reserved) return await replayCallback(callbackReplay, dependencies, now);
    const envelope = await parseSlackEnvelope(body, timestampHeader, signatureHeader);
    return await completeCallbackReplay(
      callbackReplay,
      await dispatchVerified(envelope, dependencies, now),
    );
  } catch (error) {
    const response = await inputFailure(error, dependencies, "slack", routePath, now);
    return callbackReplay === null ? response : completeCallbackReplay(callbackReplay, response);
  }
}

export async function handleTeamsCallback(
  request: Request,
  dependencies: ChatCallbackDependencies,
): Promise<Response> {
  const now = dependencies.now?.() ?? new Date();
  const routePath = routes.teams;
  let callbackReplay: CallbackReplay | null = null;
  try {
    preflight(request, routePath, "application/json");
    const appId = dependencies.teamsAppId?.trim();
    const audience = dependencies.teamsJwtAudience?.trim();
    if (
      appId === undefined ||
      appId === "" ||
      audience === undefined ||
      audience === "" ||
      appId !== audience ||
      dependencies.teamsReplies === undefined
    ) {
      return reject(dependencies, "teams", routePath, now, 401, "configuration-absent");
    }
    const authorization = singleHeader(request.headers.get("authorization"));
    const bearer = /^Bearer ([A-Za-z0-9_.-]{16,8192})$/u.exec(authorization ?? "")?.[1];
    if (bearer === undefined) {
      return reject(dependencies, "teams", routePath, now, 401, "authentication-malformed");
    }
    const body = await readBoundedBody(request);
    const verifier = dependencies.verifyTeamsToken ?? defaultTeamsVerifier;
    let token;
    try {
      token = await verifier({ token: bearer, audience, now });
    } catch {
      return reject(dependencies, "teams", routePath, now, 401, "authentication-forged");
    }
    const replayKey = await teamsReplayKey(appId, body);
    callbackReplay = await reserveCallbackReplay(dependencies, "teams", replayKey);
    if (!callbackReplay.reserved) return await replayCallback(callbackReplay, dependencies, now);
    const activity = record(parseBoundedJson(body));
    const serviceUrl = boundedString(activity?.serviceUrl, 2048);
    if (
      activity === null ||
      activity.channelId !== "msteams" ||
      serviceUrl === null ||
      !token.endorsements.includes("msteams") ||
      !sameServiceUrl(serviceUrl, token.serviceUrl)
    ) {
      return completeCallbackReplay(
        callbackReplay,
        await reject(dependencies, "teams", routePath, now, 401, "channel-authentication-failed"),
      );
    }
    const envelope = await parseTeamsEnvelope(activity, appId);
    return await completeCallbackReplay(
      callbackReplay,
      await dispatchVerified(envelope, dependencies, now),
    );
  } catch (error) {
    const response = await inputFailure(error, dependencies, "teams", routePath, now);
    return callbackReplay === null ? response : completeCallbackReplay(callbackReplay, response);
  }
}

async function parseSlackEnvelope(
  body: Uint8Array,
  timestamp: string,
  signature: string,
): Promise<VerifiedEnvelope> {
  const params = new URLSearchParams(decodeBody(body));
  const keys = [...params.keys()];
  if (keys.length > 20 || new Set(keys).size !== keys.length) {
    throw new ChatInputError(400, "invalid-envelope");
  }
  let values: Record<string, unknown>;
  if (params.has("payload")) {
    if (keys.some((key) => key !== "payload")) throw new ChatInputError(400, "invalid-envelope");
    const payloadText = boundedString(params.get("payload"), 32 * 1024);
    if (payloadText === null) throw new ChatInputError(400, "invalid-envelope");
    values = record(parseBoundedJson(encoder.encode(payloadText))) ?? {};
  } else {
    values = Object.fromEntries(params.entries());
  }
  const team = record(values.team);
  const user = record(values.user);
  const channel = record(values.channel);
  const container = record(values.container);
  if (
    Object.keys(values).length > 32 ||
    (team !== null && Object.keys(team).length > 16) ||
    (user !== null && Object.keys(user).length > 16) ||
    (channel !== null && Object.keys(channel).length > 16) ||
    (container !== null && Object.keys(container).length > 16)
  ) {
    throw new ChatInputError(400, "invalid-envelope");
  }
  const installationId = boundedString(values.team_id ?? team?.id, 256);
  const userId = boundedString(values.user_id ?? user?.id, 256);
  const conversationId = boundedString(values.channel_id ?? channel?.id, 256);
  const threadId = boundedString(
    values.thread_ts ?? container?.thread_ts ?? container?.message_ts ?? values.trigger_id,
    256,
  );
  const operation = parseSlackOperation(values);
  if (
    installationId === null ||
    userId === null ||
    conversationId === null ||
    threadId === null ||
    operation === null
  ) {
    throw new ChatInputError(400, "invalid-envelope");
  }
  return {
    platform: "slack",
    installationId,
    userId,
    conversationId,
    threadId,
    messageReference: limitedReference(threadId),
    replayKey: await slackReplayKey(body, timestamp, signature),
    operation,
    serviceUrl: null,
    activityId: null,
  };
}

async function slackReplayKey(
  body: Uint8Array,
  timestamp: string,
  signature: string,
): Promise<string> {
  return versionedDigest(["slack-replay-v1", timestamp, signature, await sha256Hex(body)]);
}

async function teamsReplayKey(appId: string, body: Uint8Array): Promise<string> {
  return versionedDigest(["teams-callback-replay-v2", "teams", appId, await sha256Hex(body)]);
}

function parseSlackOperation(values: Record<string, unknown>): ChatOperation | null {
  const actionList = values.actions;
  if (Array.isArray(actionList)) {
    if (actionList.length !== 1) return null;
    const action = record(actionList[0]);
    if (action === null || Object.keys(action).length > 8) return null;
    return operationFromNameAndValue(action?.action_id, action?.value);
  }
  const command = boundedString(values.command, 64)?.replace(/^\//u, "");
  return operationFromNameAndValue(command, values.text);
}

async function parseTeamsEnvelope(
  activity: Record<string, unknown>,
  installationId: string,
): Promise<VerifiedEnvelope> {
  const from = record(activity.from);
  const conversation = record(activity.conversation);
  const channelData = record(activity.channelData);
  const tenant = record(channelData?.tenant);
  const activityId = boundedString(activity.id, 256);
  const tenantId = boundedString(tenant?.id, 256);
  const userId = boundedString(from?.aadObjectId ?? from?.id, 256);
  const conversationId = boundedString(conversation?.id, 256);
  const threadId = boundedString(activity.replyToId ?? activity.id, 256);
  const operation = parseTeamsOperation(activity);
  if (
    Object.keys(activity).length > 32 ||
    (from !== null && Object.keys(from).length > 16) ||
    (conversation !== null && Object.keys(conversation).length > 16) ||
    (channelData !== null && Object.keys(channelData).length > 16) ||
    activityId === null ||
    tenantId === null ||
    userId === null ||
    conversationId === null ||
    threadId === null ||
    operation === null
  ) {
    throw new ChatInputError(400, "invalid-envelope");
  }
  return {
    platform: "teams",
    installationId: `${tenantId}:${installationId}`,
    userId,
    conversationId,
    threadId,
    messageReference: limitedReference(activityId),
    replayKey: await versionedDigest([
      "teams-replay-v1",
      tenantId,
      installationId,
      conversationId,
      activityId,
      boundedString(activity.type, 64) ?? "unknown",
      operation.kind,
    ]),
    operation,
    serviceUrl: boundedString(activity.serviceUrl, 2048),
    activityId,
  };
}

function parseTeamsOperation(activity: Record<string, unknown>): ChatOperation | null {
  if (activity.type === "message") {
    const text = teamsMessageText(activity);
    if (text === null) return null;
    const [name, ...rest] = text.trim().split(/\s+/u);
    return operationFromNameAndValue(name, rest.join(" "));
  }
  if (activity.type === "invoke") {
    const value = record(activity.value);
    if (value === null || Object.keys(value).length > 3) return null;
    return operationFromNameAndValue(
      value.action,
      value.policyDomain ?? value.alertId ?? value.changeId,
    );
  }
  return null;
}

function teamsMessageText(activity: Record<string, unknown>): string | null {
  const rawText = boundedString(activity.text, 2048);
  if (rawText === null) return null;
  if (activity.entities === undefined) return rawText;
  if (!Array.isArray(activity.entities) || activity.entities.length > 32) return null;
  const recipient = record(activity.recipient);
  if (recipient !== null && Object.keys(recipient).length > 16) return null;
  const recipientId = boundedString(recipient?.id, 256);
  let text = rawText;
  for (const value of activity.entities) {
    const entity = record(value);
    if (entity === null || Object.keys(entity).length > 16) return null;
    if (entity.type !== "mention") continue;
    const mentioned = record(entity.mentioned);
    const mentionText = boundedString(entity.text, 512);
    const mentionedId = boundedString(mentioned?.id, 256);
    if (
      mentioned === null ||
      Object.keys(mentioned).length > 8 ||
      mentionText === null ||
      mentionedId === null
    ) {
      return null;
    }
    if (recipientId !== null && mentionedId === recipientId) {
      text = text.replaceAll(mentionText, " ");
    }
  }
  return boundedString(text, 2048);
}

function operationFromNameAndValue(
  nameValue: unknown,
  operandValue: unknown,
): ChatOperation | null {
  const name = boundedString(nameValue, 64)?.toLowerCase().replaceAll("_", "-");
  const operand = boundedString(operandValue, 512);
  if (name === undefined || operand === null) return null;
  if (name === "posture" || name === "query-posture") {
    const policyDomain = domain(operand);
    return policyDomain === null ? null : { kind: "query-posture", policyDomain };
  }
  if (name === "acknowledge" || name === "acknowledge-alert") {
    return /^[1-9]\d{0,15}$/u.test(operand)
      ? { kind: "acknowledge-alert", alertId: operand }
      : null;
  }
  if (name === "approve" || name === "approve-change") {
    return changeId(operand) ? { kind: "approve-change", changeId: operand } : null;
  }
  if (name === "decline" || name === "decline-change") {
    return changeId(operand) ? { kind: "decline-change", changeId: operand } : null;
  }
  return null;
}

async function dispatchVerified(
  envelope: VerifiedEnvelope,
  dependencies: ChatCallbackDependencies,
  now: Date,
): Promise<Response> {
  const routePath = routes[envelope.platform];
  const identity = await dependencies.identities.resolve({
    platform: envelope.platform,
    installationId: envelope.installationId,
    userId: envelope.userId,
  });
  if (identity === null) {
    return reject(dependencies, envelope.platform, routePath, now, 403, "identity-unmapped");
  }
  const actor = await chatActor(envelope);
  if (!authorized(identity.role, envelope.operation)) {
    return reject(
      dependencies,
      envelope.platform,
      routePath,
      now,
      403,
      "role-denied",
      actor,
      identity.tenantId,
      envelope.operation.kind,
    );
  }
  const threadName = `chat-thread-v1:${await versionedDigest([
    identity.tenantId,
    envelope.platform,
    envelope.installationId,
    envelope.conversationId,
    envelope.threadId,
  ])}`;
  const thread = dependencies.threads.getByName(threadName);
  const reservation = await thread.reserve({
    replayKey: envelope.replayKey,
    operation: envelope.operation.kind,
    opaqueProductId: operationId(envelope.operation),
    messageReference: envelope.messageReference,
  });
  if (!reservation.reserved) {
    const replayStatus =
      reservation.priorOutcome === "failed"
        ? 502
        : reservation.priorOutcome === "denied"
          ? 403
          : reservation.priorOutcome === null
            ? 202
            : 200;
    const replayResult =
      reservation.priorOutcome === "failed" || reservation.priorOutcome === "denied"
        ? "failed"
        : "replayed";
    try {
      await securityEvent(dependencies, {
        kind: "replay",
        tenantId: identity.tenantId,
        platform: envelope.platform,
        routePath,
        actor,
        operation: envelope.operation.kind,
        reason: "replay",
        outcome: replayStatus,
        replayKey: envelope.replayKey,
        occurredAt: now.toISOString(),
      });
      await audit(dependencies, {
        actor,
        routePath,
        outcome: replayStatus,
        at: now,
        reason: "replay",
        operation: envelope.operation.kind,
        result: replayResult,
      });
    } catch {
      return acknowledgement(envelope.platform, 503, "failed");
    }
    return acknowledgement(
      envelope.platform,
      replayStatus,
      replayResult === "failed" ? "failed" : "accepted",
    );
  }
  await audit(dependencies, {
    actor,
    routePath,
    outcome: 202,
    at: now,
    reason: "authorized-action",
    operation: envelope.operation.kind,
    result: "started",
  });
  let result: ChatProductResult;
  try {
    result = await invokeProduct(envelope.operation, identity, dependencies);
  } catch {
    await thread.complete(envelope.replayKey, "failed");
    await audit(dependencies, {
      actor,
      routePath,
      outcome: 502,
      at: now,
      reason: "product-failure",
      operation: envelope.operation.kind,
      result: "failed",
    });
    return acknowledgement(envelope.platform, 502, "failed");
  }
  const status = result.status === "ok" ? 200 : result.status === "not-found" ? 404 : 503;
  const response = await productAcknowledgement(envelope, dependencies, status, result);
  const outcome = response.status === 200 ? status : response.status;
  const terminal: ChatTerminalOutcome =
    result.status === "ok" && outcome >= 200 && outcome < 300 ? "succeeded" : "failed";
  await audit(dependencies, {
    actor,
    routePath,
    outcome,
    at: now,
    reason:
      response.status >= 500 && response.status !== status
        ? "response-delivery-failed"
        : `product-${result.status}`,
    operation: envelope.operation.kind,
    result: terminal,
  });
  await thread.complete(envelope.replayKey, terminal);
  return response;
}

async function productAcknowledgement(
  envelope: VerifiedEnvelope,
  dependencies: ChatCallbackDependencies,
  status: number,
  result: ChatProductResult,
): Promise<Response> {
  const text = chatResultText(envelope.operation, result);
  if (envelope.platform === "slack") return slackEphemeralResponse(200, text);
  if (
    envelope.serviceUrl === null ||
    envelope.activityId === null ||
    dependencies.teamsReplies === undefined
  ) {
    return acknowledgement("teams", 503, "failed");
  }
  const reply = await dependencies.teamsReplies.reply({
    serviceUrl: envelope.serviceUrl,
    conversationId: envelope.conversationId,
    activityId: envelope.activityId,
    text,
  });
  return acknowledgement(
    "teams",
    reply.status === "sent" ? status : 502,
    reply.status === "sent" ? "accepted" : "failed",
  );
}

function invokeProduct(
  operation: ChatOperation,
  identity: ChatIdentityResolution,
  dependencies: ChatCallbackDependencies,
): Promise<ChatProductResult> {
  if (operation.kind === "query-posture") {
    return dependencies.product.queryPosture({
      tenantId: identity.tenantId,
      policyDomain: operation.policyDomain,
      actor: identity.accessEmail,
    });
  }
  if (operation.kind === "acknowledge-alert") {
    return dependencies.product.acknowledgeAlert({
      tenantId: identity.tenantId,
      alertId: operation.alertId,
      actor: identity.accessEmail,
    });
  }
  return dependencies.product.decidePendingChange({
    tenantId: identity.tenantId,
    changeId: operation.changeId,
    decision: operation.kind === "approve-change" ? "approve" : "decline",
    actor: identity.accessEmail,
  });
}

async function inputFailure(
  error: unknown,
  dependencies: ChatCallbackDependencies,
  platform: ChatPlatform,
  routePath: (typeof routes)[ChatPlatform],
  now: Date,
): Promise<Response> {
  if (error instanceof ChatInputError) {
    return reject(dependencies, platform, routePath, now, error.status, error.reason);
  }
  return reject(dependencies, platform, routePath, now, 503, "dependency-failure");
}

async function reserveCallbackReplay(
  dependencies: ChatCallbackDependencies,
  platform: ChatPlatform,
  replayKey: string,
): Promise<CallbackReplay> {
  const state = dependencies.threads.getByName(
    `chat-callback-replay-v1:${await versionedDigest([platform, replayKey])}`,
  );
  const reservation = await state.reserveCallbackReplay(replayKey);
  return {
    platform,
    key: replayKey,
    state,
    reserved: reservation.reserved,
    priorOutcome: reservation.priorOutcome,
  };
}

async function completeCallbackReplay(
  callbackReplay: CallbackReplay,
  response: Response,
): Promise<Response> {
  try {
    await callbackReplay.state.completeCallbackReplay(
      callbackReplay.key,
      callbackReplayOutcome(response.status),
    );
    return response;
  } catch {
    return acknowledgement(callbackReplay.platform, 503, "failed");
  }
}

function callbackReplayOutcome(status: number): ChatTerminalOutcome {
  if (status >= 200 && status < 300) return "succeeded";
  return status === 403 ? "denied" : "failed";
}

function replayAcknowledgement(
  platform: ChatPlatform,
  outcome: ChatTerminalOutcome | null,
): Response {
  const status =
    outcome === null ? 202 : outcome === "succeeded" ? 200 : outcome === "denied" ? 403 : 502;
  return acknowledgement(
    platform,
    status,
    status === 200 || status === 202 ? "accepted" : "failed",
  );
}

async function replayCallback(
  callbackReplay: CallbackReplay,
  dependencies: ChatCallbackDependencies,
  now: Date,
): Promise<Response> {
  const response = replayAcknowledgement(callbackReplay.platform, callbackReplay.priorOutcome);
  try {
    await audit(dependencies, {
      actor: "chat-security:unauthenticated",
      routePath: routes[callbackReplay.platform],
      outcome: response.status,
      at: now,
      reason: "replay",
    });
    return response;
  } catch {
    return acknowledgement(callbackReplay.platform, 503, "failed");
  }
}

async function reject(
  dependencies: ChatCallbackDependencies,
  platform: ChatPlatform,
  routePath: (typeof routes)[ChatPlatform],
  now: Date,
  status: number,
  reason: string,
  actor = "chat-security:unauthenticated",
  tenantId: string | null = null,
  operation: ChatOperation["kind"] | null = null,
): Promise<Response> {
  try {
    if (tenantId !== null) {
      await securityEvent(dependencies, {
        kind: "rejection",
        tenantId,
        platform,
        routePath,
        actor,
        operation,
        reason,
        outcome: status,
        replayKey: null,
        occurredAt: now.toISOString(),
      });
    }
    await audit(dependencies, { actor, routePath, outcome: status, at: now, reason });
  } catch {
    return acknowledgement(platform, 503, "failed");
  }
  return acknowledgement(platform, status, "failed");
}

async function securityEvent(
  dependencies: ChatCallbackDependencies,
  event: ChatSecurityEvent,
): Promise<void> {
  await dependencies.securityEvents.record(event);
}

async function audit(
  dependencies: ChatCallbackDependencies,
  input: {
    readonly actor: string;
    readonly routePath: (typeof routes)[ChatPlatform];
    readonly outcome: number;
    readonly at: Date;
    readonly reason: string;
    readonly operation?: string;
    readonly result?: string;
  },
): Promise<void> {
  const pathParams: Record<string, string> = { reason: input.reason };
  if (input.operation !== undefined) pathParams.operation = input.operation;
  if (input.result !== undefined) pathParams.result = input.result;
  const event: ChatAuditEvent = {
    actor: input.actor,
    method: "POST",
    routePath: input.routePath,
    pathParams,
    outcome: input.outcome,
    at: input.at.toISOString(),
  };
  await dependencies.audit.record(event);
}

function preflight(request: Request, routePath: string, contentType: string): void {
  const url = new URL(request.url);
  if (
    request.method !== "POST" ||
    url.pathname !== routePath ||
    url.protocol !== "https:" ||
    url.search !== "" ||
    !exactContentType(request, contentType)
  ) {
    throw new ChatInputError(400, "invalid-request");
  }
}

function singleHeader(value: string | null): string | null {
  if (value === null || value.includes(",")) return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 8192 ? normalized : null;
}

function sameServiceUrl(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return (
      a.protocol === "https:" &&
      b.protocol === "https:" &&
      a.username === "" &&
      b.username === "" &&
      a.password === "" &&
      b.password === "" &&
      a.href === b.href
    );
  } catch {
    return false;
  }
}

function authorized(role: AccessRole, operation: ChatOperation): boolean {
  if (operation.kind === "query-posture") return true;
  return role === "operator" || role === "admin";
}

async function chatActor(envelope: VerifiedEnvelope): Promise<string> {
  const installation = await actorComponent(envelope.installationId);
  const user = await actorComponent(envelope.userId);
  return `chat:${envelope.platform}:${installation}:${user}`;
}

async function actorComponent(value: string): Promise<string> {
  return value.length <= 128 ? value : `sha256-v1:${await sha256Hex(value)}`;
}

function operationId(operation: ChatOperation): string | null {
  if (operation.kind === "query-posture") return null;
  return operation.kind === "acknowledge-alert" ? operation.alertId : operation.changeId;
}

function domain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = normalized.split(".");
  return normalized.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? normalized
    : null;
}

function changeId(value: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value);
}

function limitedReference(value: string): string {
  return value.length <= 256 ? value : value.slice(0, 256);
}

function acknowledgement(platform: ChatPlatform, status: number, state: "accepted" | "failed") {
  return new Response(JSON.stringify({ platform, state }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
