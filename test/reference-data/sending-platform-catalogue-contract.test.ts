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

  it("encodes the versioned wire key using the full SHA-256 digest of the supplied bytes", async () => {
    // A known-answer vector checks the algorithm, byte handling, prefix and hex encoding,
    // rather than comparing the implementation with another invocation of itself.
    const version = await sendingPlatformCatalogueVersionKey(new TextEncoder().encode("abc"));

    expect(version).toBe(
      "sha256-v1:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
