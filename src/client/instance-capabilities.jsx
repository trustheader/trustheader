import { InfoIcon } from "@phosphor-icons/react";
import { createContext, useContext } from "react";

import { isCapabilityUnavailable, SELFHOST_CAPABILITIES } from "../shared/instance-capabilities.ts";
import { calloutClass } from "./shell-primitives.jsx";

export { isCapabilityUnavailable, SELFHOST_CAPABILITIES };

/**
 * Runtime capabilities reported by /api/v1/instance. Null means every standard
 * Cloudflare deployment capability is assumed available.
 */
export const InstanceCapabilitiesContext = createContext(
  /** @type {Readonly<Partial<import("../shared/instance-capabilities.ts").InstanceCapabilities>> | null} */ (
    null
  ),
);

export function useInstanceCapabilities() {
  return useContext(InstanceCapabilitiesContext);
}

export function UnavailableFeatureNotice({ title, children, capability }) {
  return (
    <section
      className={calloutClass({ className: "flex gap-3" })}
      data-capability-unavailable={capability}
      role="status"
    >
      <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <div className="grid gap-1">
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <p className="text-sm text-ink-soft">{children}</p>
      </div>
    </section>
  );
}
