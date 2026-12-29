import type { SmtpProbeAdmission } from "../../src/smtp-probe/gateway";

export function createInMemoryProbeAdmission(now: () => number = Date.now): SmtpProbeAdmission {
  const principalStarts = new Map<string, { window: number; count: number }>();
  const targetStarts = new Map<string, { window: number; count: number }>();
  const concurrent = new Map<string, number>();
  let activeWindow: number | undefined;
  return {
    async acquire(principal, target) {
      const window = Math.floor(now() / 60_000);
      if (window !== activeWindow) {
        principalStarts.clear();
        targetStarts.clear();
        activeWindow = window;
      }
      const principalRate = rate(principalStarts, principal, window);
      const targetKey = `${principal}\n${target.toLowerCase()}`;
      const targetRate = rate(targetStarts, targetKey, window);
      const active = concurrent.get(principal) ?? 0;
      if (active >= 4 || principalRate.count >= 60 || targetRate.count >= 6) return null;
      principalRate.count += 1;
      targetRate.count += 1;
      concurrent.set(principal, active + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        concurrent.set(principal, Math.max(0, (concurrent.get(principal) ?? 1) - 1));
      };
    },
  };
}

function rate(map: Map<string, { window: number; count: number }>, key: string, window: number) {
  const existing = map.get(key);
  if (existing !== undefined && existing.window === window) return existing;
  const created = { window, count: 0 };
  map.set(key, created);
  return created;
}
