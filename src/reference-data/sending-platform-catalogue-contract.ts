import type { PlatformCategory } from "../enrichment/sending-platforms";

export const SENDING_PLATFORM_CATALOGUE_FORMAT = "sending-platform-catalogue-v1" as const;
export const SENDING_PLATFORM_CATALOGUE_PREFIX = "sending-platform-catalogue" as const;
/** @public */
export const SENDING_PLATFORM_PROVIDER_IDENTITY_FIELD = "providerKey" as const;

export type SendingPlatformEntityKey = `catalogue:${string}`;
export type SendingPlatformCatalogueVersionKey = `sha256-v1:${string}`;

export interface SendingPlatformCatalogueSource {
  readonly url: string;
  readonly licence: string;
  readonly redistribution: "project-authored-metadata" | "fetch-at-runtime";
  readonly verifiedAt: string;
}

export interface SendingPlatformCatalogueRecord {
  readonly entityKey: SendingPlatformEntityKey;
  readonly providerKey: string;
  readonly displayName: string;
  readonly category: PlatformCategory;
  readonly spfInclude: string | null;
  readonly guidanceUrl: string | null;
  readonly source: SendingPlatformCatalogueSource;
}

export interface SendingPlatformCatalogueSnapshot {
  readonly format: typeof SENDING_PLATFORM_CATALOGUE_FORMAT;
  readonly versionKey: SendingPlatformCatalogueVersionKey;
  readonly refreshedAt: string;
  readonly records: readonly SendingPlatformCatalogueRecord[];
}

/** Consumers receive catalogue data through this accessor, never through R2 keys. */
export interface SendingPlatformCatalogueAccessor {
  load(): Promise<SendingPlatformCatalogueSnapshot | null>;
}

export function sendingPlatformEntityKey(providerKey: string): SendingPlatformEntityKey {
  return `catalogue:${validatedProviderKey(providerKey)}`;
}

export async function sendingPlatformCatalogueVersionKey(
  canonicalPayload: Uint8Array,
): Promise<SendingPlatformCatalogueVersionKey> {
  const digest = await crypto.subtle.digest("SHA-256", canonicalPayload);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return `sha256-v1:${hex}`;
}

function validatedProviderKey(value: string): string {
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(value)) {
    throw new Error("Sending-platform provider key is invalid.");
  }
  return value;
}
