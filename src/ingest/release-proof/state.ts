import { DurableObject } from "cloudflare:workers";
import { isLiveExpiry } from "./protocol";

const BURNED_UNTIL = "burned-until";

/** One object per authorised proof. Only private bindings can call its RPC methods. */
export class ReleaseProofState extends DurableObject {
  async burn(expiresAt: number): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!isLiveExpiry(expiresAt) || (await this.ctx.storage.get(BURNED_UNTIL)) !== undefined) {
        return false;
      }
      // Register cleanup before recording the burn. Do not admit a second request across either await.
      await this.ctx.storage.setAlarm(expiresAt);
      await this.ctx.storage.put(BURNED_UNTIL, expiresAt);
      return true;
    });
  }

  async isBurned(expiresAt: number): Promise<boolean> {
    return (
      (await this.ctx.storage.get<number>(BURNED_UNTIL)) === expiresAt && isLiveExpiry(expiresAt)
    );
  }

  async expire(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const expiresAt = await this.ctx.storage.get<number>(BURNED_UNTIL);
      if (expiresAt !== undefined && expiresAt > Date.now()) {
        await this.ctx.storage.setAlarm(expiresAt);
        return;
      }
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
    });
  }

  async alarm(): Promise<void> {
    await this.expire();
  }
}

export type ReleaseProofNamespace = Pick<DurableObjectNamespace<ReleaseProofState>, "getByName">;

/** Wrangler cannot infer the RPC class across scripts; narrow only the stub from this binding. */
export function releaseProofNamespace(
  binding: Pick<DurableObjectNamespace, "getByName">,
): ReleaseProofNamespace {
  return {
    getByName(name, options) {
      return binding.getByName(name, options) as DurableObjectStub<ReleaseProofState>;
    },
  };
}
