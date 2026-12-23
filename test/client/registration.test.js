import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  loadRegistrations,
  RegistrationView,
  registrationRefreshOutcomeMessage,
} from "../../src/client/registration.jsx";

describe("registration portfolio client", () => {
  it("requests the single registration collection and returns its bounded payload", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            status: "ok",
            data: {
              registrations: [{ domain: "example.invalid", lockCodes: [], nameservers: [] }],
            },
          }),
        ),
      ),
    );
    await expect(loadRegistrations(request)).resolves.toEqual([
      { domain: "example.invalid", lockCodes: [], nameservers: [] },
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/v1/registration", {
      headers: { accept: "application/json" },
    });
  });

  it("rejects a registration row with non-array lock or nameserver fields", async () => {
    const request = async () =>
      new Response(
        JSON.stringify({
          status: "ok",
          data: {
            registrations: [{ domain: "example.invalid", lockCodes: null, nameservers: [] }],
          },
        }),
      );

    await expect(loadRegistrations(request)).rejects.toThrow("Registration data is invalid.");
  });

  it("labels permanent, transient, and truncated refreshes as distinct outcomes", () => {
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "no-rdap-service" })).toBe(
      "No RDAP service is published for this TLD.",
    );
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "unavailable" })).toBe(
      "Registration refresh was unavailable.",
    );
    expect(
      registrationRefreshOutcomeMessage({
        refreshOutcome: "permanent-failure",
      }),
    ).toBe("The RDAP service returned a non-transient rejection.");
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "not-found" })).toBe(
      "The RDAP service did not find this registration.",
    );
    expect(registrationRefreshOutcomeMessage({ refreshOutcome: "skipped" })).toBe(
      "Registration refresh was skipped because this scheduled run was truncated.",
    );
  });

  it("renders known expiry in console UTC rather than the registry's transport format", () => {
    const markup = renderToStaticMarkup(
      createElement(RegistrationView, {
        registrations: [
          {
            domain: "example.invalid",
            refreshOutcome: "not-yet-observed",
            expiresAt: "2028-11-02T18:45:39+01:00",
            lockCodes: [],
            nameservers: [],
            delegationSigned: null,
          },
        ],
      }),
    );
    expect(markup).toContain('dateTime="2028-11-02T18:45:39+01:00"');
    expect(markup).toContain(">02 Nov 2028, 17:45 UTC</time>");
  });

  it("renders populated registration data as a bounded, focusable list table", () => {
    const markup = renderToStaticMarkup(
      createElement(RegistrationView, {
        registrations: [
          {
            domain: "mail.example.invalid",
            registrationDomain: "example.invalid",
            noObservedMail: false,
            refreshOutcome: "not-yet-observed",
            expiresAt: null,
            lockCodes: [],
            nameservers: [],
            delegationSigned: null,
          },
        ],
      }),
    );

    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Registration portfolio"');
    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain("<table");
    expect(markup).toContain("<caption");
    expect(markup).toContain("mail.example.invalid");
    expect(markup).toContain("Parent registration: example.invalid");
    expect(markup).toContain("Registration has not yet been checked.");
  });
});
