import type { ClaimResult } from "../../shared/types";
import { DEFAULT_CHANNEL_RATE_LIMIT } from "./rate-limit";

/** The existing per-tenant coordinator is the durable chat ceiling authority. */
export interface ChatCeilingCoordinator {
  claimEvent(key: string, withinMs: number): Promise<ClaimResult>;
  confirmEvent(key: string, claimToken: string): Promise<boolean>;
  releaseClaim(key: string, claimToken: string): Promise<boolean>;
}

export interface ChatChannelCeiling {
  /** Reserve one notification slot for a channel without contacting its target. */
  reserve(channelId: string, withinMs: number, maxPerWindow?: number): Promise<boolean>;
}

const CHANNEL_CEILING_KEY_PREFIX = "alert-chat-ceiling:v1:";

/**
 * The tenant is already the Durable Object identity, so the event key only
 * needs an unambiguous channel identity. Length delimiting keeps arbitrary
 * channel text from sharing a key while retaining a stable human-inspectable
 * representation in the coordinator's event_claim table.
 */
export function channelCeilingKey(channelId: string): string {
  if (channelId.trim() === "") {
    throw new Error("chat channel ID is required");
  }
  return `${CHANNEL_CEILING_KEY_PREFIX}${String(channelId.length)}:${channelId}`;
}

export function channelCeilingSlotKey(channelId: string, slot: number): string {
  if (!Number.isSafeInteger(slot) || slot < 0) {
    throw new Error("chat channel ceiling slot is invalid");
  }
  const base = channelCeilingKey(channelId);
  return slot === 0 ? base : `${base}:slot:${String(slot)}`;
}

export function createDurableChatChannelCeiling(
  coordinator: ChatCeilingCoordinator,
  options?: { readonly maxPerWindow?: number },
): ChatChannelCeiling {
  const defaultMaxPerWindow = options?.maxPerWindow ?? DEFAULT_CHANNEL_RATE_LIMIT.maxPerWindow;
  if (!Number.isSafeInteger(defaultMaxPerWindow) || defaultMaxPerWindow < 1) {
    throw new Error("chat channel ceiling maxPerWindow is invalid");
  }
  return {
    async reserve(channelId, withinMs, maxPerWindow = defaultMaxPerWindow): Promise<boolean> {
      if (!Number.isSafeInteger(maxPerWindow) || maxPerWindow < 1) {
        throw new Error("chat channel ceiling maxPerWindow is invalid");
      }
      for (let slot = 0; slot < maxPerWindow; slot += 1) {
        const key = channelCeilingSlotKey(channelId, slot);
        const claim = await coordinator.claimEvent(key, withinMs);
        if (!claim.claimed) continue;
        if (claim.claimToken === null) {
          throw new Error("chat channel ceiling claim has no token");
        }

        // Confirm before the network request. The claimEvent primitive is
        // otherwise only held for its unconfirmed grace period; confirmation is
        // what makes the configured window durable across retries and isolates.
        const confirmed = await coordinator.confirmEvent(key, claim.claimToken);
        if (confirmed) return true;

        await coordinator.releaseClaim(key, claim.claimToken);
        throw new Error("chat channel ceiling claim could not be confirmed");
      }
      return false;
    },
  };
}
