import type { ClaimResult } from '../../shared/types';

/** The existing per-tenant coordinator is the durable chat ceiling authority. */
export interface ChatCeilingCoordinator {
  claimEvent(key: string, withinMs: number): Promise<ClaimResult>;
  confirmEvent(key: string, claimToken: string): Promise<boolean>;
  releaseClaim(key: string, claimToken: string): Promise<boolean>;
}

export interface ChatChannelCeiling {
  /** Reserve one notification slot for a channel without contacting its target. */
  reserve(channelId: string, withinMs: number): Promise<boolean>;
}

const CHANNEL_CEILING_KEY_PREFIX = 'alert-chat-ceiling:v1:';

/**
 * The tenant is already the Durable Object identity, so the event key only
 * needs an unambiguous channel identity. Length delimiting keeps arbitrary
 * channel text from sharing a key while retaining a stable human-inspectable
 * representation in the coordinator's event_claim table.
 */
export function channelCeilingKey(channelId: string): string {
  if (channelId.trim() === '') {
    throw new Error('chat channel ID is required');
  }
  return `${CHANNEL_CEILING_KEY_PREFIX}${String(channelId.length)}:${channelId}`;
}

export function createDurableChatChannelCeiling(
  coordinator: ChatCeilingCoordinator,
): ChatChannelCeiling {
  return {
    async reserve(channelId, withinMs): Promise<boolean> {
      const key = channelCeilingKey(channelId);
      const claim = await coordinator.claimEvent(key, withinMs);
      if (!claim.claimed) return false;
      if (claim.claimToken === null) {
        throw new Error('chat channel ceiling claim has no token');
      }

      // Confirm before the network request. The claimEvent primitive is
      // otherwise only held for its unconfirmed grace period; confirmation is
      // what makes the configured window durable across retries and isolates.
      const confirmed = await coordinator.confirmEvent(key, claim.claimToken);
      if (confirmed) return true;

      await coordinator.releaseClaim(key, claim.claimToken);
      throw new Error('chat channel ceiling claim could not be confirmed');
    },
  };
}
