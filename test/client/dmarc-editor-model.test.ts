import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  parseDmarcRecord,
  type DmarcFailureOption,
  type DmarcPolicy,
} from "../../src/assessment/checks/dmarc/record";
import {
  buildDmarcPreview,
  createInitialDmarcDraft,
  dmarcDraftsEqual,
  extractObservedDmarcRecord,
  toggleFailureOption,
  toggleLegacySamplingRemoval,
} from "../../src/client/dmarc-editor-model";

const policyArb = fc.constantFrom<DmarcPolicy>("none", "quarantine", "reject");
const optionalPolicyArb = fc.constantFrom<"" | DmarcPolicy>("", "none", "quarantine", "reject");
const optionalAlignArb = fc.constantFrom<"" | "r" | "s">("", "r", "s");
const optionalTestArb = fc.constantFrom<"" | "y" | "n">("", "y", "n");
const failureOptionsArb: fc.Arbitrary<readonly DmarcFailureOption[]> = fc.oneof(
  fc.constant<readonly DmarcFailureOption[]>([]),
  fc
    .tuple(fc.constantFrom<"" | "0" | "1">("", "0", "1"), fc.boolean(), fc.boolean())
    .map(([first, d, s]) => {
      const list: DmarcFailureOption[] = [];
      if (first !== "") list.push(first);
      if (d) list.push("d");
      if (s) list.push("s");
      return list;
    }),
);
const uriListArb = fc.array(
  fc.oneof(
    fc.stringMatching(/^[a-z]{3,8}$/).map((local) => `mailto:${local}@reports.example.invalid`),
    fc.stringMatching(/^[a-z]{3,8}$/).map((slug) => `https://reports.example.invalid/${slug}`),
  ),
  { minLength: 0, maxLength: 2 },
);

describe("guided DMARC editor model", () => {
  it("round-trips every guided field and unknown tag back through parseDmarcRecord", () => {
    fc.assert(
      fc.property(
        policyArb,
        optionalPolicyArb,
        optionalPolicyArb,
        optionalAlignArb,
        optionalAlignArb,
        optionalTestArb,
        uriListArb,
        uriListArb,
        failureOptionsArb,
        fc.array(
          fc.record({
            name: fc.constantFrom("future", "ext", "customx"),
            value: fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
          }),
          { maxLength: 2 },
        ),
        (p, sp, np, adkim, aspf, t, ruaUris, rufUris, fo, rawUnknown) => {
          const seen = new Set<string>();
          const unknownTags = rawUnknown.filter((entry) => {
            if (seen.has(entry.name)) return false;
            seen.add(entry.name);
            return true;
          });

          const preview = buildDmarcPreview({
            p,
            sp,
            np,
            adkim,
            aspf,
            t,
            rua: ruaUris.join(", "),
            ruf: rufUris.join(", "),
            fo,
            unknownTags,
          });

          expect(preview.valid).toBe(true);
          if (!preview.valid) return;

          const parsed = parseDmarcRecord(preview.value);
          expect(parsed.valid).toBe(true);
          expect(parsed.tags.p).toBe(p);
          expect(parsed.tags.sp).toBe(sp === "" ? null : sp);
          expect(parsed.tags.np).toBe(np === "" ? null : np);
          expect(parsed.tags.adkim).toBe(adkim === "" ? null : adkim);
          expect(parsed.tags.aspf).toBe(aspf === "" ? null : aspf);
          expect(parsed.tags.t).toBe(t === "" ? null : t);
          expect(parsed.tags.rua?.map((entry) => entry.uri) ?? []).toEqual(ruaUris);
          expect(parsed.tags.ruf?.map((entry) => entry.uri) ?? []).toEqual(rufUris);
          expect(parsed.tags.fo ?? []).toEqual(fo);
          expect(parsed.unknownTags).toEqual(
            Object.fromEntries(unknownTags.map((entry) => [entry.name, entry.value])),
          );

          const rehydrated = createInitialDmarcDraft(preview.value);
          expect(rehydrated.observedErrors).toEqual([]);
          expect(
            dmarcDraftsEqual(rehydrated.draft, {
              p,
              sp,
              np,
              adkim,
              aspf,
              t,
              rua: ruaUris.join(", "),
              ruf: rufUris.join(", "),
              fo,
              unknownTags,
            }),
          ).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("initialises from monitoring when no observed DMARC record exists", () => {
    const initial = createInitialDmarcDraft(null);
    expect(initial.hasObservedRecord).toBe(false);
    expect(initial.observedErrors).toEqual([]);
    expect(buildDmarcPreview(initial.draft)).toEqual({
      valid: true,
      value: "v=DMARC1; p=none",
      error: null,
      warnings: expect.any(Array),
    });
  });

  it("preserves legacy sampling (pct < 100) until explicitly converted and restores it on undo", () => {
    const observed = "v=DMARC1; p=reject; pct=10; rua=mailto:agg@example.invalid";
    const initial = createInitialDmarcDraft(observed);

    expect(initial.hasObservedRecord).toBe(true);
    expect(initial.observedLegacyPct).toBe(10);
    expect(initial.draft.pct).toBe(10);
    expect(initial.observedWarnings).toContain(
      "The pct tag is legacy syntax and is not part of RFC 9989.",
    );

    const untouchedPreview = buildDmarcPreview(initial.draft);
    expect(untouchedPreview.valid).toBe(true);
    if (!untouchedPreview.valid) return;
    expect(untouchedPreview.value).toBe(observed);
    expect(parseDmarcRecord(untouchedPreview.value).tags.pct).toBe(10);
    expect(dmarcDraftsEqual(initial.draft, initial.draft)).toBe(true);

    const convertedDraft = toggleLegacySamplingRemoval(
      initial.draft,
      true,
      initial.observedLegacyPct,
    );
    expect(convertedDraft.pct).toBeUndefined();
    expect(dmarcDraftsEqual(convertedDraft, initial.draft)).toBe(false);

    const convertedPreview = buildDmarcPreview(convertedDraft);
    expect(convertedPreview.valid).toBe(true);
    if (!convertedPreview.valid) return;
    expect(convertedPreview.value).toBe("v=DMARC1; p=reject; rua=mailto:agg@example.invalid");
    expect(parseDmarcRecord(convertedPreview.value).tags.pct).toBeNull();

    const restoredDraft = toggleLegacySamplingRemoval(
      convertedDraft,
      false,
      initial.observedLegacyPct,
    );
    expect(dmarcDraftsEqual(restoredDraft, initial.draft)).toBe(true);

    const fullPct = createInitialDmarcDraft(
      "v=DMARC1; p=reject; pct=100; rua=mailto:agg@example.invalid",
    );
    expect(fullPct.observedLegacyPct).toBeNull();
    expect(fullPct.draft.pct).toBeUndefined();
    expect(fullPct.observedWarnings).toContain(
      "The pct tag is legacy syntax and is not part of RFC 9989.",
    );

    expect(buildDmarcPreview({ ...initial.draft, pct: 101 })).toMatchObject({
      valid: false,
      value: null,
    });
  });

  it("strips obsolete size suffixes on observed URIs and preserves unknown tags and psd", () => {
    const initial = createInitialDmarcDraft(
      "v=DMARC1; p=quarantine; psd=u; rua=mailto:agg@example.invalid!10m; custom=val",
    );
    expect(initial.hasObservedRecord).toBe(true);
    expect(initial.draft.rua).toBe("mailto:agg@example.invalid");
    expect(initial.draft.psd).toBe("u");
    expect(initial.draft.unknownTags).toEqual([{ name: "custom", value: "val" }]);

    const preview = buildDmarcPreview({ ...initial.draft, p: "reject" });
    expect(preview.valid).toBe(true);
    if (!preview.valid) return;
    const reparsed = parseDmarcRecord(preview.value);
    expect(reparsed.tags.p).toBe("reject");
    expect(reparsed.tags.psd).toBe("u");
    expect(reparsed.unknownTags).toEqual({ custom: "val" });
  });

  it("keeps 0 and 1 mutually exclusive when toggling failure options", () => {
    let options = toggleFailureOption([], "0", true);
    options = toggleFailureOption(options, "d", true);
    expect(options).toEqual(["0", "d"]);

    options = toggleFailureOption(options, "1", true);
    expect(options).toEqual(["1", "d"]);

    options = toggleFailureOption(options, "0", true);
    expect(options).toEqual(["0", "d"]);
  });

  it("rejects invalid or empty comma-separated reporting URIs without throwing", () => {
    const initial = createInitialDmarcDraft("v=DMARC1; p=none");
    expect(buildDmarcPreview({ ...initial.draft, rua: "not-a-uri" })).toMatchObject({
      valid: false,
      value: null,
    });
    expect(buildDmarcPreview({ ...initial.draft, rua: "mailto:a@example.invalid," })).toMatchObject(
      {
        valid: false,
        value: null,
        error: "Tag rua contains an empty URI.",
      },
    );
    expect(
      buildDmarcPreview({ ...initial.draft, ruf: "mailto:a@example.invalid, " }),
    ).toMatchObject({
      valid: false,
      value: null,
      error: "Tag ruf contains an empty URI.",
    });
  });

  it("rejects unescaped semicolons and control characters in reporting URIs while allowing percent-encoded %3B", () => {
    const initial = createInitialDmarcDraft("v=DMARC1; p=reject");

    for (const tag of ["rua", "ruf"] as const) {
      for (const malicious of [
        "https://reports.example.invalid/;sp=none",
        "mailto:dmarc@example.invalid;sp=none",
        "mailto:agg@example.invalid, https://reports.example.invalid/;sp=none",
      ]) {
        const preview = buildDmarcPreview({ ...initial.draft, [tag]: malicious });
        expect(preview).toMatchObject({
          valid: false,
          value: null,
        });
        expect(preview.error).toMatch(/semicolon|%3B/iu);
      }

      for (const withControl of [
        "https://reports.example.invalid/\nsp=none",
        "mailto:dmarc@example.invalid\u0000",
        "https://reports.example.invalid/\tpath",
      ]) {
        const preview = buildDmarcPreview({ ...initial.draft, [tag]: withControl });
        expect(preview).toMatchObject({
          valid: false,
          value: null,
        });
      }
    }

    const encodedPreview = buildDmarcPreview({
      ...initial.draft,
      rua: "https://reports.example.invalid/%3Bsp=none",
      ruf: "mailto:dmarc%3Btest@example.invalid",
    });
    expect(encodedPreview.valid).toBe(true);
    if (!encodedPreview.valid) return;
    expect(encodedPreview.value).toBe(
      "v=DMARC1; p=reject; rua=https://reports.example.invalid/%3Bsp=none; ruf=mailto:dmarc%3Btest@example.invalid",
    );
    const reparsed = parseDmarcRecord(encodedPreview.value);
    expect(reparsed.valid).toBe(true);
    expect(reparsed.tags.sp).toBeNull();
    expect(reparsed.tags.rua?.map((entry) => entry.uri)).toEqual([
      "https://reports.example.invalid/%3Bsp=none",
    ]);
    expect(reparsed.tags.ruf?.map((entry) => entry.uri)).toEqual([
      "mailto:dmarc%3Btest@example.invalid",
    ]);
  });

  it("surfaces errors from malformed observed records and flags multiple DMARC records", () => {
    const malformed = createInitialDmarcDraft("v=dmarc1; p=reject; extra=kept");
    expect(malformed.observedErrors.length).toBeGreaterThan(0);
    expect(malformed.draft.p).toBe("reject");
    expect(malformed.draft.unknownTags).toEqual([{ name: "extra", value: "kept" }]);

    const extracted = extractObservedDmarcRecord(
      {
        records: [
          {
            name: "_dmarc.example.invalid",
            observed: [
              "v=spf1 -all",
              "v=DMARC1; p=none; rua=mailto:a@example.invalid",
              "v=DMARC1; p=reject",
            ],
          },
        ],
      },
      "example.invalid",
    );
    expect(extracted).toEqual({
      observedRecord: "v=DMARC1; p=none; rua=mailto:a@example.invalid",
      multipleObserved: true,
    });
  });
});
