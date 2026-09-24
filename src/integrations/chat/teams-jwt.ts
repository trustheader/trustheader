import {
  decodeProtectedHeader,
  importJWK,
  type JWK,
  jwtVerify,
  type ProtectedHeaderParameters,
} from "jose";

import { defaultFetch } from "../../shared/fetcher";
import { boundedString, parseBoundedJson, record } from "./bounds";
import type { TeamsTokenVerifier, VerifiedTeamsToken } from "./types";

export const BOT_CONNECTOR_ISSUER = "https://api.botframework.com";
export const BOT_CONNECTOR_OPENID =
  "https://login.botframework.com/v1/.well-known/openidconfiguration";
const CACHE_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_KID_REFRESH_COOLDOWN_MS = 60 * 1000;
const KEY_FETCH_TIMEOUT_MS = 5_000;
const MAX_TEAMS_AUTH_DOCUMENT_BYTES = 64 * 1024;

export interface TeamsResolvedKey {
  readonly key: CryptoKey;
  readonly endorsements: readonly string[];
}

export interface TeamsJwtOptions {
  readonly audience: string;
  readonly now: Date;
  resolveKey(header: ProtectedHeaderParameters): Promise<TeamsResolvedKey>;
}

export async function verifyTeamsJwt(
  token: string,
  options: TeamsJwtOptions,
): Promise<VerifiedTeamsToken> {
  const header = decodeProtectedHeader(token);
  if (header.alg !== "RS256" || boundedString(header.kid, 256) === null) {
    throw new Error("Teams JWT header is invalid");
  }
  const resolved = await options.resolveKey(header);
  if (!resolved.endorsements.includes("msteams")) {
    throw new Error("Teams signing key lacks the required endorsement");
  }
  const { payload } = await jwtVerify(token, resolved.key, {
    algorithms: ["RS256"],
    issuer: BOT_CONNECTOR_ISSUER,
    audience: options.audience,
    clockTolerance: 300,
    currentDate: options.now,
    requiredClaims: ["iss", "aud", "exp", "serviceurl"],
  });
  const serviceUrl = boundedString(payload.serviceurl, 2048);
  if (serviceUrl === null) throw new Error("Teams JWT service URL is invalid");
  return { serviceUrl, endorsements: [...resolved.endorsements] };
}

export function createBotConnectorTokenVerifier(
  fetcher: typeof fetch = defaultFetch,
): TeamsTokenVerifier {
  let cached: {
    readonly expiresAt: number;
    readonly refreshedAt: number;
    readonly keys: readonly BotJwk[];
  } | null = null;
  let refreshInFlight: Promise<readonly BotJwk[]> | null = null;
  let failedAt: number | null = null;
  const resolveKey = async (
    header: ProtectedHeaderParameters,
    now: Date,
  ): Promise<TeamsResolvedKey> => {
    const kid = boundedString(header.kid, 256);
    if (kid === null) throw new Error("Teams JWT key ID is invalid");
    const nowMs = now.valueOf();
    const hadFreshCache = cached !== null && cached.expiresAt > nowMs;
    let keys = hadFreshCache ? (cached?.keys ?? []) : await refresh(now);
    let match = keys.find((key) => key.kid === kid);
    if (
      match === undefined &&
      hadFreshCache &&
      (cached === null || nowMs - cached.refreshedAt >= UNKNOWN_KID_REFRESH_COOLDOWN_MS)
    ) {
      keys = await refresh(now);
      match = keys.find((key) => key.kid === kid);
    }
    if (match === undefined) throw new Error("Teams JWT key is unavailable");
    const key = await importJWK(match, "RS256");
    if (!(key instanceof CryptoKey)) throw new Error("Teams JWT key is invalid");
    return { key, endorsements: match.endorsements };
  };
  const refresh = async (now: Date): Promise<readonly BotJwk[]> => {
    if (
      failedAt !== null &&
      now.valueOf() - failedAt >= 0 &&
      now.valueOf() - failedAt < UNKNOWN_KID_REFRESH_COOLDOWN_MS
    ) {
      throw new Error("Teams signing key refresh is temporarily unavailable");
    }
    if (refreshInFlight !== null) return refreshInFlight;
    refreshInFlight = refreshKeys(now);
    try {
      const keys = await refreshInFlight;
      failedAt = null;
      return keys;
    } catch (error) {
      failedAt = now.valueOf();
      throw error;
    } finally {
      refreshInFlight = null;
    }
  };
  const refreshKeys = async (now: Date): Promise<readonly BotJwk[]> => {
    const signal = AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS);
    const metadataResponse = await fetcher(BOT_CONNECTOR_OPENID, { redirect: "manual", signal });
    if ((metadataResponse.status >= 300 && metadataResponse.status < 400) || !metadataResponse.ok)
      throw new Error("Teams OpenID metadata is unavailable");
    const metadata = record(await readAuthDocument(metadataResponse, "Teams OpenID metadata"));
    const issuer = boundedString(metadata?.issuer, 256);
    const jwksUri = boundedHttpsUrl(metadata?.jwks_uri, "login.botframework.com");
    const algorithms = metadata?.id_token_signing_alg_values_supported;
    if (
      issuer !== BOT_CONNECTOR_ISSUER ||
      jwksUri === null ||
      !Array.isArray(algorithms) ||
      !algorithms.includes("RS256")
    ) {
      throw new Error("Teams OpenID metadata is invalid");
    }
    const keysResponse = await fetcher(jwksUri, { redirect: "manual", signal });
    if ((keysResponse.status >= 300 && keysResponse.status < 400) || !keysResponse.ok)
      throw new Error("Teams signing keys are unavailable");
    const payload = record(await readAuthDocument(keysResponse, "Teams signing keys"));
    if (!Array.isArray(payload?.keys) || payload.keys.length > 32) {
      throw new Error("Teams signing keys are invalid");
    }
    const keys = payload.keys.map(botJwk).filter((key): key is BotJwk => key !== null);
    if (keys.length === 0) throw new Error("Teams signing keys contain no usable key");
    cached = { expiresAt: now.valueOf() + CACHE_MS, refreshedAt: now.valueOf(), keys };
    return keys;
  };
  return ({ token, audience, now }) =>
    verifyTeamsJwt(token, { audience, now, resolveKey: (header) => resolveKey(header, now) });
}

async function readAuthDocument(response: Response, label: string): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!/^\d+$/u.test(declared) || !Number.isSafeInteger(length)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${label} length is invalid`);
    }
    if (length > MAX_TEAMS_AUTH_DOCUMENT_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${label} is too large`);
    }
  }
  if (response.body === null) return parseBoundedJson(new Uint8Array());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_TEAMS_AUTH_DOCUMENT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`${label} is too large`);
      }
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
  return parseBoundedJson(body);
}

type BotJwk = JWK & { readonly kid: string; readonly endorsements: readonly string[] };

function botJwk(value: unknown): BotJwk | null {
  const item = record(value);
  const kid = boundedString(item?.kid, 256);
  const endorsements = item?.endorsements;
  if (
    item === null ||
    kid === null ||
    item.kty !== "RSA" ||
    (item.alg !== undefined && item.alg !== "RS256") ||
    !Array.isArray(endorsements) ||
    endorsements.length > 16 ||
    endorsements.some((value) => boundedString(value, 64) === null)
  ) {
    return null;
  }
  return { ...item, kid, endorsements: endorsements as string[] };
}

function boundedHttpsUrl(value: unknown, exactHost: string): string | null {
  const candidate = boundedString(value, 2048);
  if (candidate === null) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" &&
      url.hostname === exactHost &&
      url.port === "" &&
      url.username === "" &&
      url.password === ""
      ? url.href
      : null;
  } catch {
    return null;
  }
}
