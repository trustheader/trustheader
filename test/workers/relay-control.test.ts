import { describe, expect, it } from "vitest";

import RelayControlEntrypoint from "../../src/workers/relay-control";

describe("relay-control Worker entrypoint", () => {
  it("fails closed over HTTP without touching control state", async () => {
    const entrypoint = new RelayControlEntrypoint({ props: {} } as never, {} as never);

    const response = await entrypoint.fetch(
      new Request("https://relay-control.example.invalid/v1/send"),
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("");
  });
});
