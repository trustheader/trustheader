import type { JWTPayload } from "jose";

import type { AuthenticatedApiRateLimitAdmission } from "../coordination/authenticated-api-rate-limiter";
import { apiError } from "./http";

const MAX_IDENTITY_LENGTH = 512;

export async function enforceAuthenticatedApiRateLimit(
  payload: JWTPayload,
  limiter: AuthenticatedApiRateLimiterNamespace | undefined,
): Promise<Response | null> {
  const identityKey = authenticatedIdentityKey(payload);
  if (identityKey === null) {
    return apiError(403, "access-denied", "Access denied");
  }
  if (limiter === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    const admission = await limiter.getByName(identityKey).admit();
    return admission.admitted
      ? null
      : apiError(429, "rate-limit-exceeded", "Rate limit exceeded", {
          "retry-after": String(admission.retryAfterSeconds),
        });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

export interface AuthenticatedApiRateLimiterNamespace {
  getByName(name: string): {
    admit(): Promise<AuthenticatedApiRateLimitAdmission>;
  };
}

export function authenticatedIdentityKey(payload: JWTPayload): string | null {
  const subject = identityClaim(payload.sub);
  if (subject !== null) return `access:subject:${subject}`;

  const serviceName = identityClaim(payload.common_name);
  return serviceName === null ? null : `access:service:${serviceName}`;
}

function identityClaim(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized !== "" && normalized.length <= MAX_IDENTITY_LENGTH ? normalized : null;
}
