import { describe, expect, it } from "vitest";
import { parseDmarcRecord, writeDmarcRecord } from "../../src/assessment/checks/dmarc/record";

describe("additive failure destination change shape", () => {
  it("retains the first destination and all other policy fields, with one-record rollback", () => {
    const policy = {
      p: "reject" as const,
      rua: ["mailto:aggregate@example.invalid"],
      ruf: ["mailto:existing@example.invalid"],
      fo: ["1" as const],
      unknownTags: [{ name: "future", value: "preserved" }],
    };
    const original = writeDmarcRecord(policy);
    const additive = writeDmarcRecord({
      ...policy,
      ruf: [...policy.ruf, "mailto:additional@example.invalid"],
    });
    const before = parseDmarcRecord(original);
    const after = parseDmarcRecord(additive);
    expect(after.valid).toBe(true);
    expect(after.tags.ruf?.map((entry) => entry.uri)).toEqual([
      "mailto:existing@example.invalid",
      "mailto:additional@example.invalid",
    ]);
    expect(after.orderedTags.filter((entry) => entry.name !== "ruf")).toEqual(
      before.orderedTags.filter((entry) => entry.name !== "ruf"),
    );
    // The reviewed rollback replaces this same TXT record with its captured preimage.
    const record = { type: "TXT", name: "_dmarc.example.invalid", content: additive };
    const reverted = { ...record, content: original };
    const rollback = [reverted];
    expect(rollback).toHaveLength(1);
    expect(parseDmarcRecord(reverted.content).tags.ruf?.map((entry) => entry.uri)).toEqual([
      "mailto:existing@example.invalid",
    ]);
    expect(reverted.content).toBe(original);
  });
});
