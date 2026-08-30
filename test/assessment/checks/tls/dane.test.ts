import { describe, expect, it } from "vitest";

import dane from "../../../../src/assessment/checks/tls/dane";
import type { Resolver } from "../../../../src/shared/resolver";

describe("DANE structural check", () => {
  it("reports absent DANE as informational and partial coverage as a warning", async () => {
    const absent = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([], true);
    });
    await expect(
      dane.check.run({ domain: "example.invalid", resolver: absent }),
    ).resolves.toMatchObject({ status: "info" });

    const partial = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message(
          [
            { name, type: 15, TTL: 60, data: "10 mx1.invalid." },
            { name, type: 15, TTL: 60, data: "20 mx2.invalid." },
          ],
          true,
        );
      }
      if (name === "_25._tcp.mx1.invalid" && type === "TLSA") {
        return message([{ name, type: 52, TTL: 60, data: "3 1 1 0123" }], true);
      }
      return message([], true);
    });
    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver: partial,
    });
    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("partial");
  });

  it("rejects unsigned TLSA and records the live-matching limitation", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }]);
      }
      return message([{ name, type: 52, TTL: 60, data: "3 1 1 0123" }]);
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("decorative");
    expect(finding.detail).toContain("Live certificate matching");
  });

  it("flags malformed TLSA data instead of treating it as absent DANE", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([{ name, type: 52, TTL: 60, data: "not TLSA data" }], true);
    });

    await expect(dane.check.run({ domain: "example.invalid", resolver })).resolves.toMatchObject({
      status: "fail",
    });
  });

  it("fails invalid TLSA data before warning about partial MX coverage", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message(
          [
            { name, type: 15, TTL: 60, data: "10 mx1.invalid." },
            { name, type: 15, TTL: 60, data: "20 mx2.invalid." },
          ],
          true,
        );
      }
      if (name === "_25._tcp.mx1.invalid" && type === "TLSA") {
        return message([{ name, type: 52, TTL: 60, data: "3 1 1 not-hex" }], true);
      }
      return message([], true);
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("invalid");
    expect(finding.detail).not.toContain("partial");
  });

  it("keeps DNS-only TLSA evidence skipped instead of counting it as a pass", async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === "example.invalid" && type === "MX") {
        return message([{ name, type: 15, TTL: 60, data: "10 mx.invalid." }], true);
      }
      return message([{ name, type: 52, TTL: 60, data: `3 1 1 ${"ab".repeat(32)}` }], true);
    });

    const finding = await dane.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("recommended, DNSSEC-validated TLSA records");
    expect(finding.detail).toContain("Live certificate matching");
  });
});

function jsonResolver(
  response: (
    name: string,
    type: string,
  ) => {
    Status: number;
    AD?: boolean;
    Answer: readonly {
      name: string;
      type: number;
      TTL: number;
      data: string;
    }[];
  },
): Resolver {
  return {
    query(name, type): Promise<never> {
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: response(name, type),
      }) as never;
    },
  };
}

function message(
  Answer: readonly { name: string; type: number; TTL: number; data: string }[],
  AD?: boolean,
) {
  return AD === undefined ? { Status: 0, Answer } : { Status: 0, AD, Answer };
}
