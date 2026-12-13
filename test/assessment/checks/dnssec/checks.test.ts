import { describe, expect, it } from "vitest";

import algorithm from "../../../../src/assessment/checks/dnssec/algorithm";
import chainBroken from "../../../../src/assessment/checks/dnssec/chain-broken";
import records from "../../../../src/assessment/checks/dnssec/records";
import {
  dnskeyKeyTag,
  matchesDsDnskey,
  parseWireMessage,
  type DnskeyData,
} from "../../../../src/assessment/checks/dnssec/wire";
import type { Resolver } from "../../../../src/shared/resolver";

describe("DNSSEC checks", () => {
  it("rejects malformed wire responses before interpreting DNSSEC records", () => {
    expect(() => parseWireMessage(new ArrayBuffer(3))).toThrow("truncated");
  });

  it("recomputes a DS SHA-256 digest from canonical owner wire name and DNSKEY RDATA", async () => {
    const key: DnskeyData = {
      flags: 257,
      algorithm: 13,
      publicKey: new Uint8Array([1, 2, 3, 4]),
    };
    const owner = new Uint8Array([
      7,
      ...new TextEncoder().encode("example"),
      7,
      ...new TextEncoder().encode("invalid"),
      0,
    ]);
    const keyData = new Uint8Array([1, 1, 3, 13, 1, 2, 3, 4]);
    const material = new Uint8Array(owner.length + keyData.length);
    material.set(owner);
    material.set(keyData, owner.length);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));

    await expect(
      matchesDsDnskey(
        {
          keyTag: dnskeyKeyTag(key),
          algorithm: 13,
          digestType: 2,
          digest,
        },
        key,
        "example.invalid",
      ),
    ).resolves.toBe(true);

    const rootDigest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array([0, ...keyData])),
    );
    await expect(
      matchesDsDnskey(
        {
          keyTag: dnskeyKeyTag(key),
          algorithm: 13,
          digestType: 2,
          digest: rootDigest,
        },
        key,
        ".",
      ),
    ).resolves.toBe(true);
  });

  it("retains DNS record sections so authority data is not mistaken for an answer", () => {
    const parsed = parseWireMessage(
      wireMessage({ authority: record(43, new Uint8Array([0, 0, 13, 2])) }),
    );

    expect(parsed.records).toMatchObject([{ section: "authority", type: 43 }]);
  });

  it("marks absent DNSSEC as skipped rather than passing", async () => {
    const resolver = wireResolver(() => wireMessage());

    await expect(records.check.run({ domain: "example.invalid", resolver })).resolves.toMatchObject(
      { status: "skipped" },
    );
  });

  it("detects the validating versus checking-disabled SERVFAIL differential", async () => {
    const resolver = wireResolver((_name, _type, checkingDisabled, secondary) => {
      if (secondary) {
        return wireMessage({ authenticatedData: true });
      }
      return checkingDisabled ? wireMessage({ answer: aRecord() }) : wireMessage({ status: 2 });
    });

    const finding = await chainBroken.check.run({
      domain: "example.invalid",
      resolver,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("prevents all validating resolution");
  });

  it("skips AD comparison when the independent resolver does not return NOERROR", async () => {
    const resolver = wireResolver((_name, _type, _checkingDisabled, secondary) =>
      secondary ? wireMessage({ status: 2 }) : wireMessage({ authenticatedData: true }),
    );

    await expect(
      chainBroken.check.run({ domain: "example.invalid", resolver }),
    ).resolves.toMatchObject({ status: "skipped" });
  });

  it("flags deprecated DNSSEC algorithms and NSEC3 iterations above zero", async () => {
    const deprecatedResolver = wireResolver((_name, type) =>
      type === "DNSKEY"
        ? wireMessage({
            answer: record(48, new Uint8Array([1, 0, 3, 5, 1, 1])),
          })
        : wireMessage(),
    );
    const deprecated = await algorithm.check.run({
      domain: "example.invalid",
      resolver: deprecatedResolver,
    });
    expect(deprecated.status).toBe("warn");
    expect(deprecated.detail).toContain("RFC 9905");

    const nsec3Resolver = wireResolver((_name, type) => {
      if (type === "DNSKEY")
        return wireMessage({
          answer: record(48, new Uint8Array([1, 0, 3, 13, 1, 1, 1])),
        });
      if (type === "NSEC3")
        return wireMessage({
          answer: record(50, new Uint8Array([1, 0, 0, 1, 0, 1, 0])),
        });
      return wireMessage();
    });
    const nsec3 = await algorithm.check.run({
      domain: "example.invalid",
      resolver: nsec3Resolver,
    });
    expect(nsec3.status).toBe("warn");
    expect(nsec3.detail).toContain("requires 0");
  });

  it("returns null for an unsupported DS digest type before comparing keyTag", async () => {
    const key: DnskeyData = {
      flags: 256,
      algorithm: 13,
      publicKey: new Uint8Array([9, 8, 7, 6]),
    };

    await expect(
      matchesDsDnskey(
        {
          keyTag: dnskeyKeyTag(key) ^ 0xffff,
          algorithm: 13,
          digestType: 3, // GOST / unsupported digest type
          digest: new Uint8Array(32),
        },
        key,
        "example.invalid",
      ),
    ).resolves.toBeNull();
  });

  it("reports fail rather than skipped when validating DNSSEC record queries SERVFAIL but CD=1 returns DNSSEC records", async () => {
    const resolver = wireResolver((_name, type, checkingDisabled) => {
      if (!checkingDisabled) {
        return wireMessage({ status: 2 });
      }
      if (type === "DS") {
        return wireMessage({ answer: record(43, new Uint8Array([0, 1, 13, 2, 1, 2, 3, 4])) });
      }
      if (type === "DNSKEY") {
        return wireMessage({ answer: record(48, new Uint8Array([1, 1, 3, 13, 1, 2, 3, 4])) });
      }
      return wireMessage();
    });

    const finding = await records.check.run({
      domain: "example.invalid",
      resolver,
      now: Date.now(),
      dnssecExpiryWarningMs: 14 * 24 * 60 * 60 * 1_000,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("SERVFAIL");
  });

  it("does not attribute an ordinary DS response to recovery of failed DNSKEY or RRSIG queries", async () => {
    const resolver = wireResolver((_name, type) =>
      type === "DS"
        ? wireMessage({ answer: record(43, new Uint8Array([0, 1, 13, 2, 1, 2, 3, 4])) })
        : wireMessage({ status: 2 }),
    );
    const finding = await records.check.run({ domain: "example.invalid", resolver });
    expect(finding.status).toBe("skipped");
  });

  it.each([0, 2])(
    "falls back from A status %i to MX/NS/SOA for mail-only domains",
    async (aStatus) => {
      const resolver = wireResolver((_name, type, checkingDisabled, secondary) => {
        if (secondary) {
          return wireMessage({ status: 2 });
        }
        if (!checkingDisabled) {
          return wireMessage({ status: type === "A" ? aStatus : 2 });
        }
        if (type === "A") {
          return wireMessage({ status: 0 });
        }
        if (type === "MX") {
          return wireMessage({ answer: record(15, new Uint8Array([0, 10, 0])) });
        }
        return wireMessage({ status: 0 });
      });

      const finding = await chainBroken.check.run({
        domain: "mailonly.invalid",
        resolver,
      });

      expect(finding.status).toBe("fail");
      expect(finding.detail).toContain("prevents all validating resolution");
    },
  );
});

function wireResolver(
  response: (
    name: string,
    type: string,
    checkingDisabled: boolean,
    secondary: boolean,
  ) => ArrayBuffer,
): Resolver {
  return {
    query(name, type, options): Promise<never> {
      return Promise.resolve({
        transport: "wire",
        resolver: options?.resolver ?? "primary",
        message: response(
          name,
          type,
          options?.checkingDisabled === true,
          options?.resolver === "secondary",
        ),
      }) as never;
    },
  };
}

function wireMessage(
  options: {
    status?: number;
    authenticatedData?: boolean;
    answer?: Uint8Array;
    authority?: Uint8Array;
  } = {},
): ArrayBuffer {
  const answer = options.answer;
  const authority = options.authority;
  const bytes = new Uint8Array(12 + (answer?.length ?? 0) + (authority?.length ?? 0));
  const view = new DataView(bytes.buffer);
  view.setUint16(
    2,
    0x8000 | (options.authenticatedData === true ? 0x0020 : 0) | (options.status ?? 0),
  );
  view.setUint16(6, answer === undefined ? 0 : 1);
  view.setUint16(8, authority === undefined ? 0 : 1);
  if (answer !== undefined) bytes.set(answer, 12);
  if (authority !== undefined) bytes.set(authority, 12 + (answer?.length ?? 0));
  return bytes.buffer;
}

function record(type: number, data: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + 10 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint16(1, type);
  view.setUint16(3, 1);
  view.setUint16(9, data.length);
  bytes.set(data, 11);
  return bytes;
}

function aRecord(): Uint8Array {
  return record(1, new Uint8Array([192, 0, 2, 1]));
}
