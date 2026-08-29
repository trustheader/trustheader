import type { Resolver } from "../../../shared/resolver";

export type BlocklistReputation = "sbl" | "css" | "xbl" | "drop" | "dynamic-range";

export type BlocklistUnavailableReason =
  | "disabled"
  | "unconfigured"
  | "invalid-key"
  | "resolver-unconfigured"
  | "public-resolver"
  | "rate-limited"
  | "provider-sentinel"
  | "unknown-provider-code"
  | "dns-error"
  | "invalid-response"
  | "invalid-ip"
  | "no-observed-sources"
  | "source-bound-exceeded";

export interface BlocklistListing {
  readonly code: string;
  readonly reputation: BlocklistReputation;
  readonly informational: boolean;
}

export interface BlocklistAddressResult {
  readonly ip: string;
  readonly status: "listed" | "informational" | "unlisted" | "unavailable";
  readonly listings: readonly BlocklistListing[];
  readonly reason: BlocklistUnavailableReason | null;
  readonly detail: string | null;
}

export interface BlocklistDnsRecord {
  readonly name?: string;
  readonly type: number;
  readonly TTL?: number;
  readonly data: string;
}

export interface BlocklistDnsJsonMessage {
  readonly Status: number;
  readonly Answer?: readonly BlocklistDnsRecord[];
}

export type BlocklistDnsResponse =
  | {
      readonly transport: "json";
      readonly message: BlocklistDnsJsonMessage;
    }
  | {
      readonly transport: "wire";
      readonly message: ArrayBuffer;
    };

/** A narrow adapter keeps the blocklist check independent of the resolver implementation. */
export interface BlocklistDnsResolver {
  query(name: string): Promise<BlocklistDnsResponse>;
}

export interface BlocklistCheckOptions {
  /** Defaults to false. The caller must opt in explicitly for every deployment. */
  readonly enabled?: boolean;
  /** The deployment-owned DQS key. It is never returned in a result. */
  readonly key?: string;
  /** Preferred path: adapt the shared assessment resolver to this narrow interface. */
  readonly resolver?: BlocklistDnsResolver;
  /** Standalone adapter path for wiring/tests; production wiring should use the shared resolver. */
  readonly dohEndpoint?: string;
  readonly fetcher?: typeof fetch;
  readonly zone?: string;
  readonly concurrency?: number;
}

export interface SharedBlocklistResolverAdapter {
  readonly resolver: Resolver;
}
