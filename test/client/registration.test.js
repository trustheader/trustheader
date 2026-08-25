import { describe, expect, it, vi } from "vitest";
import { loadRegistrations } from "../../src/client/registration.jsx";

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
});
