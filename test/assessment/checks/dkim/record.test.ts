import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseDkimRecord } from "../../../../src/assessment/checks/dkim/record";

describe("DKIM key record parsing", () => {
  it("parses every standard key-record tag", () => {
    const parsed = parseDkimRecord(
      "v=DKIM1; k=ed25519; p=MTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=; t=y:s; h=sha256:sha1; s=email:*; n=rotation=20key",
    );

    expect(parsed).toMatchObject({
      valid: true,
      revoked: false,
      tags: {
        v: "DKIM1",
        k: "ed25519",
        p: "MTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
        t: ["y", "s"],
        h: ["sha256", "sha1"],
        s: ["email", "*"],
        n: "rotation key",
      },
    });
    expect(parsed.errors).toEqual([]);
  });

  it("preserves and rejects an unsupported version without misreporting its position", () => {
    const parsed = parseDkimRecord("v=DKIM2; p=; T=y");

    expect(parsed.tags.v).toBe("DKIM2");
    expect(parsed.unknownTags).toEqual({ T: "y" });
    expect(parsed.errors).toContain("The DKIM version DKIM2 is unsupported.");
    expect(parsed.errors).not.toContain("The v tag must be first when present.");
  });
});

const hyphenWordArb = fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,6}[a-z0-9])?$/);
const listEntryArb = fc.oneof(hyphenWordArb, fc.constant("*"));
const keyBytesArb = fc.oneof(
  fc.constant(""),
  fc
    .uint8Array({ minLength: 1, maxLength: 32 })
    .map((bytes) => btoa(String.fromCharCode(...bytes))),
);
const notesSegmentArb = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9 _.-]{1,8}$/),
  fc.integer({ min: 32, max: 126 }).map((code) => `=${code.toString(16).padStart(2, "0")}`),
);

describe("DKIM key record parsing properties", () => {
  it("accepts arbitrary valid DKIM1 records, defaults, whitespace-padded base64, and quoted-printable notes", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(hyphenWordArb, { nil: undefined }),
        keyBytesArb,
        fc.option(fc.array(listEntryArb, { minLength: 1, maxLength: 3 }), { nil: undefined }),
        fc.option(fc.array(listEntryArb, { minLength: 1, maxLength: 3 }), { nil: undefined }),
        fc.option(fc.array(listEntryArb, { minLength: 1, maxLength: 3 }), { nil: undefined }),
        fc.option(fc.array(notesSegmentArb, { minLength: 1, maxLength: 4 }), { nil: undefined }),
        fc.option(
          fc
            .stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,6}$/)
            .filter((name) => !["v", "k", "p", "t", "h", "s", "n"].includes(name)),
          {
            nil: undefined,
          },
        ),
        fc.boolean(),
        (includeVersion, k, p, t, h, s, notesParts, extraName, trailingSemicolon) => {
          const parts: string[] = [];
          if (includeVersion) parts.push("v=DKIM1");
          if (k !== undefined) parts.push(`k=${k}`);
          const paddedP = p.length > 4 ? `${p.slice(0, 4)} ${p.slice(4)}` : p;
          parts.push(`p=${paddedP}`);
          if (t !== undefined) parts.push(`t=${t.join(":")}`);
          if (h !== undefined) parts.push(`h=${h.join(":")}`);
          if (s !== undefined) parts.push(`s=${s.join(":")}`);
          const rawNotes = notesParts?.join("");
          if (rawNotes !== undefined) parts.push(`n=${rawNotes}`);
          if (extraName !== undefined) parts.push(`${extraName}=ext`);

          const raw = `${parts.join("; ")}${trailingSemicolon ? ";" : ""}`;
          const parsed = parseDkimRecord(raw);

          expect(parsed.valid).toBe(true);
          expect(parsed.errors).toEqual([]);
          expect(parsed.revoked).toBe(p === "");
          expect(parsed.tags.v).toBe("DKIM1");
          expect(parsed.tags.k).toBe(k ?? "rsa");
          expect(parsed.tags.p).toBe(p);
          expect(parsed.tags.t).toEqual(t ?? []);
          expect(parsed.tags.h).toEqual(h ?? null);
          expect(parsed.tags.s).toEqual(s ?? ["*"]);
          if (rawNotes === undefined) {
            expect(parsed.tags.n).toBeNull();
          } else {
            const expectedNotes = rawNotes
              .trim()
              .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
                String.fromCodePoint(Number.parseInt(hex, 16)),
              );
            expect(parsed.tags.n).toBe(expectedNotes);
          }
          expect(parsed.unknownTags).toEqual(extraName === undefined ? {} : { [extraName]: "ext" });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("accepts case-insensitive k, h, s, and t values per RFC 6376 and normalises them to lowercase", () => {
    const parsed = parseDkimRecord("v=DKIM1; k=RSA; h=SHA256:SHA1; s=EMAIL; t=Y:S; p=YWJj");
    expect(parsed.valid).toBe(true);
    expect(parsed.tags.k).toBe("rsa");
    expect(parsed.tags.h).toEqual(["sha256", "sha1"]);
    expect(parsed.tags.s).toEqual(["email"]);
    expect(parsed.tags.t).toEqual(["y", "s"]);
  });

  it("rejects missing p, malformed tags, bad quoted-printable, invalid base64, and duplicate tags", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          hyphenWordArb.map((k) => `v=DKIM1; k=${k}`),
          hyphenWordArb.map((k) => `k=${k}; v=DKIM1; p=`),
          fc.constant("v=DKIM1;; p="),
          hyphenWordArb.map((tag) => `v=DKIM1; ${tag}; p=`),
          fc.constant("v=DKIM1; 1bad=x; p="),
          fc.constant("v=DKIM1; k=-bad; p="),
          fc.constant("v=DKIM1; p=YWJj; p=YWJj"),
          fc.stringMatching(/^[A-Za-z0-9+/]{1,3}$/).map((badB64) => `v=DKIM1; p=${badB64}`),
          fc.constant("v=DKIM1; p=; t=bad_flag"),
          fc.stringMatching(/^[G-Z]{2}$/).map((badHex) => `v=DKIM1; p=; n=bad=${badHex}`),
        ),
        (raw) => {
          const parsed = parseDkimRecord(raw);
          expect(parsed.valid).toBe(false);
          expect(parsed.errors.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(fc.string(), (arbitrary) => {
        const parsed = parseDkimRecord(arbitrary);
        expect(typeof parsed.valid).toBe("boolean");
        expect(parsed.valid).toBe(parsed.errors.length === 0);
      }),
      { numRuns: 100 },
    );
  });
});
