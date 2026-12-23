import type { JWTPayload } from "jose";

import { type AccessAuthorization, accessAuthorizationFromPayload } from "../security/roles";
import type { ApiRouteDescriptor } from "./contract";

export interface AuthorizationDecision {
  readonly allowed: boolean;
  readonly reason: "allowed" | "access-denied";
}

/** Apply the declared rule, including checks deferred until the handler has validated its context. */
export function permitsAccess(
  authorization: AccessAuthorization | null,
  access: ApiRouteDescriptor["access"],
): boolean {
  switch (access) {
    case "authenticated":
    case "with-role":
      return true;
    case "admin":
    case "audited-admin":
    case "admin-after-configuration":
      return authorization?.role === "admin";
    case "non-bootstrap-operator":
    case "operator":
      return (
        (authorization?.role === "operator" || authorization?.role === "admin") &&
        (access === "operator" || !authorization.bootstrapOpen)
      );
  }
}

export async function authorize(
  identity: JWTPayload,
  route: Pick<ApiRouteDescriptor, "access">,
  _request: Request,
): Promise<AuthorizationDecision> {
  return permitsAccess(accessAuthorizationFromPayload(identity), route.access)
    ? { allowed: true, reason: "allowed" }
    : { allowed: false, reason: "access-denied" };
}
