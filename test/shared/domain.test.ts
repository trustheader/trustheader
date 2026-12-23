import { describe, expect, it } from "vitest";

import { parseDomain } from "../../src/shared/domain";

const LONGEST = `${`${"a".repeat(63)}.`.repeat(3)}${"a".repeat(61)}`;

describe("parseDomain", () => {
  it.each([
    ["example.com", "example.com"],
    ["EXAMPLE.com", "example.com"],
    ["example.com.", "example.com"],
    [" example.com ", "example.com"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ["localhost", "localhost"],
    [LONGEST, LONGEST],
    [`${LONGEST}.`, LONGEST],
  ])("reads %j as %j", (value, domain) => {
    expect(parseDomain(value)).toBe(domain);
  });

  it.each([
    "",
    ".",
    "example.com..",
    "a..b",
    ".example.com",
    "-a.com",
    "a-.com",
    "a_b.com",
    "exam ple.com",
    "b\u{fc}cher.example",
    "*.example.com",
    `${"a".repeat(64)}.com`,
    `${LONGEST}a`,
    undefined,
    null,
    42,
  ])("refuses %j", (value) => {
    expect(parseDomain(value)).toBeNull();
  });

  it("refuses a bare name when two labels are required", () => {
    expect(parseDomain("localhost", { minLabels: 2 })).toBeNull();
    expect(parseDomain("localhost.", { minLabels: 2 })).toBeNull();
    expect(parseDomain("example.com", { minLabels: 2 })).toBe("example.com");
  });
});
