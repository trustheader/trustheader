import { describe, expect, it } from "vitest";

import {
  sendingPlatformCatalogueVersionKey,
  sendingPlatformEntityKey,
} from "../../src/reference-data/sending-platform-catalogue-contract";

describe("sending-platform catalogue contract", () => {
  it("derives the frozen source-entity identity from the provider key", () => {
    expect(sendingPlatformEntityKey("fictional-mail")).toBe("catalogue:fictional-mail");
    expect(() => sendingPlatformEntityKey("Fictional Mail")).toThrow(/provider key/u);
  });

  it("derives a deterministic content version from canonical bytes", async () => {
    const first = await sendingPlatformCatalogueVersionKey(
      new TextEncoder().encode('{"providerKey":"fictional-mail"}'),
    );
    const second = await sendingPlatformCatalogueVersionKey(
      new TextEncoder().encode('{"providerKey":"fictional-mail"}'),
    );
    const changed = await sendingPlatformCatalogueVersionKey(
      new TextEncoder().encode('{"providerKey":"fictional-mail-2"}'),
    );

    expect(first).toMatch(/^sha256-v1:[0-9a-f]{64}$/u);
    expect(second).toBe(first);
    expect(changed).not.toBe(first);
  });
});
