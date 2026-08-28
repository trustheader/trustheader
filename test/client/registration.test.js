import { describe, expect, it, vi } from "vitest";
import {
  loadRegistrations,
  registrationRefreshOutcomeMessage,
} from "../../src/client/registration.jsx";

describe("registration portfolio client", () => {
  it("requests the single registration collection and returns its bounded payload", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            status: "ok",
            data: { registrations: [{ domain: "example.invalid" }] },
          }),
        ),
      ),
    );
    await expect(loadRegistrations(request)).resolves.toEqual([{ domain: "example.invalid" }]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/v1/registration");
  });

  it("labels permanent, transient, and truncated refreshes as distinct outcomes", () => {
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "no-rdap-service" })).toBe(
      "No RDAP service is published for this TLD.",
    );
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "unavailable" })).toBe(
      "Registration refresh was temporarily unavailable.",
    );
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "skipped" })).toBe(
      "Registration refresh was skipped because this scheduled run was truncated.",
    );
  });
});
