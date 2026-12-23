import {
  issueRelayCredential,
  RELAY_MESSAGE_LIMIT_BYTES,
  type RelayCredentialStore,
  type RelayMailer,
  rotateRelayCredential,
  submitRelayMessage,
} from "../../features/relay";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/relay" },
  { method: "POST", path: "/api/v1/relay" },
];

export interface RelayApiDependencies {
  readonly relayCredentials?: RelayCredentialStore;
  /** Root supplies the existing alerting/channels-backed adapter; direct EMAIL use is forbidden. */
  readonly relayMailer?: RelayMailer;
  readonly relayEnabled?: string;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & RelayApiDependencies,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== "/api/v1/relay") return null;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const store = context.relayCredentials;
  if (store === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  if (request.method === "GET") {
    try {
      const credentials = await store.list(context.tenantId);
      return apiSuccess({ credentials: credentials.map(publicCredential) });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (request.method !== "POST")
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET, POST",
    });
  const body = await readJson(request, RELAY_MESSAGE_LIMIT_BYTES);
  if (body === null) return apiError(400, "invalid-request", "Invalid request");
  if (body.action === "issue") {
    const issued = await issueFromBody(body, store, context.tenantId);
    return issued === null
      ? apiError(400, "invalid-request", "Invalid request")
      : apiSuccess(
          {
            credential: publicCredential(issued.credential),
            credentialValue: issued.presentedCredential,
          },
          201,
        );
  }
  if (body.action === "rotate") {
    if (typeof body.credentialId !== "string")
      return apiError(400, "invalid-request", "Invalid request");
    try {
      const issued = await rotateRelayCredential({
        store,
        tenantId: context.tenantId,
        credentialId: body.credentialId,
      });
      return issued === null
        ? apiError(404, "resource-not-found", "Relay credential not found")
        : apiSuccess({
            credential: publicCredential(issued.credential),
            credentialValue: issued.presentedCredential,
          });
    } catch {
      return apiError(400, "invalid-request", "Invalid request");
    }
  }
  if (body.action === "revoke") {
    if (typeof body.credentialId !== "string")
      return apiError(400, "invalid-request", "Invalid request");
    try {
      const revoked = await store.revoke(
        context.tenantId,
        body.credentialId,
        new Date().toISOString(),
      );
      return revoked
        ? apiSuccess({ revoked: true })
        : apiError(404, "resource-not-found", "Relay credential not found");
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  return apiError(400, "invalid-request", "Invalid request");
}

/**
 * Reserved for the separate root-owned relay Worker entrypoint. The Access-
 * protected app Worker must never bypass its Access gate to invoke this path;
 * control-plane actions never reach this function.
 * @public
 */
export async function handleSubmission(
  request: Request,
  dependencies: RelayApiDependencies,
): Promise<Response> {
  if (dependencies.relayEnabled !== "true" || dependencies.relayMailer === undefined) {
    return apiError(404, "route-not-found", "API route not found");
  }
  const store = dependencies.relayCredentials;
  if (store === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  const body = await readJson(request, RELAY_MESSAGE_LIMIT_BYTES);
  if (body === null || !isSubmission(body)) {
    return apiError(400, "invalid-request", "Invalid request");
  }
  const result = await submitRelayMessage({
    store,
    mailer: dependencies.relayMailer,
    presentedCredential: bearerCredential(request),
    from: body.from,
    to: body.to,
    subject: body.subject,
    text: body.text,
  });
  if (result.outcome === "delivered")
    return apiSuccess({ accepted: true, sendId: result.sendId }, 202);
  if (result.outcome === "delivery-uncertain")
    return apiSuccess({ accepted: true, sendId: result.sendId, deliveryState: "uncertain" }, 202);
  if (result.outcome === "delivery-failed")
    return apiError(503, "internal-error", "Relay delivery is unavailable");
  if (result.outcome === "rejected-authentication") {
    return apiError(401, "authentication-required", "Relay authentication failed");
  }
  return apiError(
    result.outcome === "rejected-rate-limit" ? 429 : 400,
    result.outcome === "rejected-rate-limit" ? "rate-limit-exceeded" : "invalid-request",
    "Relay submission was rejected",
  );
}

async function issueFromBody(
  body: Record<string, unknown>,
  store: RelayCredentialStore,
  tenantId: string,
) {
  if (
    typeof body.fromDomain !== "string" ||
    !Array.isArray(body.envelopeAllowlist) ||
    !body.envelopeAllowlist.every((value) => typeof value === "string") ||
    typeof body.rateLimitPerMinute !== "number"
  )
    return null;
  try {
    return await issueRelayCredential({
      store,
      tenantId,
      fromDomain: body.fromDomain,
      envelopeAllowlist: body.envelopeAllowlist,
      rateLimitPerMinute: body.rateLimitPerMinute,
    });
  } catch {
    return null;
  }
}

function publicCredential(credential: {
  credentialId: string;
  fromDomain: string;
  envelopeAllowlist: readonly string[];
  rateLimitPerMinute: number;
  state: string;
  issuedAt: string;
  revokedAt: string | null;
}) {
  return {
    credentialId: credential.credentialId,
    fromDomain: credential.fromDomain,
    envelopeAllowlist: credential.envelopeAllowlist,
    rateLimitPerMinute: credential.rateLimitPerMinute,
    state: credential.state,
    issuedAt: credential.issuedAt,
    revokedAt: credential.revokedAt,
  };
}
function bearerCredential(request: Request): string | null {
  const value = request.headers.get("authorization");
  const match = /^Bearer\s+(.+)$/iu.exec(value ?? "");
  return match?.[1] ?? null;
}
function isSubmission(body: Record<string, unknown>): body is Record<string, unknown> & {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
} {
  return (
    typeof body.from === "string" &&
    typeof body.to === "string" &&
    typeof body.subject === "string" &&
    typeof body.text === "string"
  );
}
async function readJson(
  request: Request,
  maximum: number,
): Promise<Record<string, unknown> | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) return null;
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximum) return null;
      parts.push(part.value);
    }
    const value = JSON.parse(new TextDecoder().decode(concat(parts, length)));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    await reader.cancel();
  }
}
function concat(parts: readonly Uint8Array[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
