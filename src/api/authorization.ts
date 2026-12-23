import type { JWTPayload } from "jose";

import { accessAuthorizationFromPayload } from "../security/roles";
import { DIAGNOSTICS_COUNTER_REBUILD_PATH } from "./diagnostics";
import type { ApiRouteDescriptor } from "./contract";

export interface AuthorizationDecision {
  readonly allowed: boolean;
  readonly reason: "allowed" | "access-denied";
}

export async function authorize(
  identity: JWTPayload,
  route: ApiRouteDescriptor,
  _request: Request,
): Promise<AuthorizationDecision> {
  const authorization = accessAuthorizationFromPayload(identity);
  if (authorization === null) return denied();
  if (authorization.role === "admin") return allowed();
  if (authorization.role === "viewer") return denied();
  return route.path.startsWith("/api/v1/roles") ||
    route.path === DIAGNOSTICS_COUNTER_REBUILD_PATH ||
    route.path.startsWith("/api/v1/proof-dns/") ||
    route.path === "/api/v1/relay"
    ? denied()
    : allowed();
}

function allowed(): AuthorizationDecision {
  return { allowed: true, reason: "allowed" };
}

function denied(): AuthorizationDecision {
  return { allowed: false, reason: "access-denied" };
}
