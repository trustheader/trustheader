import {
  issueRelayCredential,
  RELAY_MESSAGE_LIMIT_BYTES,
  type RelayCredentialStore,
  rotateRelayCredential,
} from "../../features/relay";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";
import { readRequestJsonObject } from "../request-body";

export const routes = [
  { method: "GET", path: "/api/v1/relay", access: "audited-admin", handler: handle },
  { method: "POST", path: "/api/v1/relay", access: "admin", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export interface RelayApiDependencies {
  readonly relayCredentials?: RelayCredentialStore;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & RelayApiDependencies,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== "/api/v1/relay") return null;
  try {
    await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
      true,
    );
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
  const body = await readRequestJsonObject(request, RELAY_MESSAGE_LIMIT_BYTES);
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
