import type { PublicSuffixIndex } from "../dmarc/public-suffix";

export type LookalikeTechnique =
  | "homoglyph"
  | "bitsquatting"
  | "transposition"
  | "omission"
  | "insertion"
  | "repetition"
  | "keyboard-adjacent"
  | "hyphenation"
  | "subdomain-insertion"
  | "vowel-swap"
  | "pluralisation"
  | "tld-swap";

export const LOOKALIKE_TECHNIQUES: readonly LookalikeTechnique[] = Object.freeze([
  "homoglyph",
  "bitsquatting",
  "transposition",
  "omission",
  "insertion",
  "repetition",
  "keyboard-adjacent",
  "hyphenation",
  "subdomain-insertion",
  "vowel-swap",
  "pluralisation",
  "tld-swap",
]);

export interface LookalikePermutation {
  readonly candidate: string;
  readonly techniques: readonly LookalikeTechnique[];
}

export interface LookalikePermutationOptions {
  readonly maxCandidates?: number;
  readonly tlds?: readonly string[];
  /** Use the current PSL index so multi-label suffixes stay intact. */
  readonly publicSuffixIndex?: PublicSuffixIndex;
}

const DEFAULT_MAX_CANDIDATES = 512;
const DEFAULT_TLDS = Object.freeze([
  "com",
  "net",
  "org",
  "co",
  "io",
  "app",
  "dev",
  "info",
  "biz",
  "site",
  "online",
  "xyz",
]);

const UNICODE_CONFUSABLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  a: ["а", "ɑ", "α"],
  b: ["Ь", "Ƅ"],
  c: ["с", "ϲ"],
  d: ["ԁ"],
  e: ["е", "ε"],
  g: ["ɡ"],
  h: ["һ"],
  i: ["і", "ι"],
  j: ["ј"],
  k: ["к"],
  l: ["ⅼ", "ӏ"],
  m: ["ｍ"],
  n: ["ո"],
  o: ["о", "ο", "օ"],
  p: ["р", "ρ"],
  r: ["г"],
  s: ["ѕ"],
  t: ["т"],
  v: ["ν"],
  w: ["ԝ"],
  x: ["х", "χ"],
  y: ["у"],
  z: ["ᴢ"],
});

const KEYBOARD_NEIGHBOURS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "1": ["2", "q"],
  "2": ["1", "3", "q", "w"],
  "3": ["2", "4", "w", "e"],
  "4": ["3", "5", "e", "r"],
  "5": ["4", "6", "r", "t"],
  "6": ["5", "7", "t", "y"],
  "7": ["6", "8", "y", "u"],
  "8": ["7", "9", "u", "i"],
  "9": ["8", "0", "i", "o"],
  "0": ["9", "o", "p"],
  q: ["w", "a", "1", "2"],
  w: ["q", "e", "a", "s", "2", "3"],
  e: ["w", "r", "s", "d", "3", "4"],
  r: ["e", "t", "d", "f", "4", "5"],
  t: ["r", "y", "f", "g", "5", "6"],
  y: ["t", "u", "g", "h", "6", "7"],
  u: ["y", "i", "h", "j", "7", "8"],
  i: ["u", "o", "j", "k", "8", "9"],
  o: ["i", "p", "k", "l", "9", "0"],
  p: ["o", "l", "0"],
  a: ["q", "w", "s", "z"],
  s: ["w", "e", "a", "d", "x", "z"],
  d: ["e", "r", "s", "f", "c", "x"],
  f: ["r", "t", "d", "g", "v", "c"],
  g: ["t", "y", "f", "h", "b", "v"],
  h: ["y", "u", "g", "j", "n", "b"],
  j: ["u", "i", "h", "k", "m", "n"],
  k: ["i", "o", "j", "l", "m"],
  l: ["o", "p", "k"],
  z: ["a", "s", "x"],
  x: ["s", "d", "z", "c"],
  c: ["d", "f", "x", "v"],
  v: ["f", "g", "c", "b"],
  b: ["g", "h", "v", "n"],
  n: ["h", "j", "b", "m"],
  m: ["j", "k", "n"],
});

export function generateLookalikePermutations(
  domain: string,
  options: LookalikePermutationOptions = {},
): readonly LookalikePermutation[] {
  const target = parseTargetDomain(domain, options.publicSuffixIndex);
  const maxCandidates = boundedMax(options.maxCandidates);
  const tlds = (options.tlds ?? DEFAULT_TLDS).filter(isDnsLabel);
  const candidates = new Map<string, Set<LookalikeTechnique>>();

  const add = (brand: string, technique: LookalikeTechnique): void => {
    const candidate = toAsciiCandidate(`${brand}.${target.suffix}`);
    if (candidate === null || isSelfOrSubdomain(candidate, target.root)) return;
    const existing = candidates.get(candidate);
    if (existing === undefined) {
      candidates.set(candidate, new Set([technique]));
    } else {
      existing.add(technique);
    }
  };

  const characters = Array.from(target.brand);
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index] ?? "";
    for (const replacement of UNICODE_CONFUSABLES[character] ?? []) {
      add(replaceAt(characters, index, replacement), "homoglyph");
    }
    if (isAsciiAlphaNumeric(character)) {
      const code = character.charCodeAt(0);
      for (const mask of [1, 2, 4, 8, 16, 32, 64]) {
        const replacement = String.fromCharCode(code ^ mask);
        if (isAsciiAlphaNumeric(replacement)) {
          add(replaceAt(characters, index, replacement), "bitsquatting");
        }
      }
    }
    const keyboard = KEYBOARD_NEIGHBOURS[character] ?? [];
    for (const replacement of keyboard) {
      add(replaceAt(characters, index, replacement), "keyboard-adjacent");
    }
    if (character.toLowerCase() in VOWEL_SWAPS) {
      for (const replacement of VOWEL_SWAPS[character.toLowerCase()] ?? []) {
        add(replaceAt(characters, index, replacement), "vowel-swap");
      }
    }
    add(replaceAt(characters, index, `${character}${character}`), "repetition");
    add(removeAt(characters, index), "omission");
  }

  for (let index = 0; index < characters.length - 1; index += 1) {
    const next = characters[index + 1];
    if (next === undefined || next === characters[index]) continue;
    const swapped = [...characters];
    swapped[index] = next;
    swapped[index + 1] = characters[index] ?? next;
    add(swapped.join(""), "transposition");
    add(
      `${characters.slice(0, index + 1).join("")}-${characters.slice(index + 1).join("")}`,
      "hyphenation",
    );
  }

  for (let index = 0; index <= characters.length; index += 1) {
    for (const insertion of ["a", "e", "i", "o", "u", "0", "1"]) {
      add(insertAt(characters, index, insertion), "insertion");
    }
  }

  for (let index = 1; index < characters.length; index += 1) {
    const left = characters.slice(0, index).join("");
    const right = characters.slice(index).join("");
    if (left === "" || right === "" || left.endsWith("-") || right.startsWith("-")) continue;
    addWithSuffix(
      `${left}.${right}`,
      target.suffix,
      target.root,
      candidates,
      "subdomain-insertion",
    );
  }

  add(`${target.brand}s`, "pluralisation");
  if (target.brand.endsWith("y") && target.brand.length > 1) {
    add(`${target.brand.slice(0, -1)}ies`, "pluralisation");
  }
  if (target.brand.endsWith("s") && target.brand.length > 1) {
    add(target.brand.slice(0, -1), "pluralisation");
  }

  const tld = target.suffix.split(".").at(-1) ?? "";
  for (const replacement of tlds) {
    if (replacement === tld) continue;
    const suffix = target.suffix.includes(".")
      ? `${target.suffix.split(".").slice(0, -1).join(".")}.${replacement}`
      : replacement;
    const candidate = toAsciiCandidate(`${target.brand}.${suffix}`);
    if (candidate === null || isSelfOrSubdomain(candidate, target.root)) continue;
    const existing = candidates.get(candidate);
    if (existing === undefined) {
      candidates.set(candidate, new Set(["tld-swap"]));
    } else {
      existing.add("tld-swap");
    }
  }

  const sorted = [...candidates.entries()].sort(([left], [right]) => left.localeCompare(right));
  return Object.freeze(
    sorted.slice(0, maxCandidates).map(([candidate, techniques]) =>
      Object.freeze({
        candidate,
        techniques: Object.freeze(
          LOOKALIKE_TECHNIQUES.filter((technique) => techniques.has(technique)),
        ),
      }),
    ),
  );
}

const VOWEL_SWAPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  a: ["e", "i", "o", "u"],
  e: ["a", "i", "o", "u"],
  i: ["a", "e", "o", "u"],
  o: ["a", "e", "i", "u"],
  u: ["a", "e", "i", "o"],
});

function parseTargetDomain(
  domain: string,
  publicSuffixIndex?: PublicSuffixIndex,
): {
  readonly root: string;
  readonly brand: string;
  readonly suffix: string;
} {
  const normalised = domain.trim().toLowerCase().replace(/\.$/u, "");
  if (!isCandidateDomain(normalised)) {
    throw new Error("Lookalike monitoring requires a valid domain.");
  }
  const root =
    publicSuffixIndex?.organisationalDomain(normalised) ?? fallbackRegistrableDomain(normalised);
  if (root === null) {
    throw new Error("Lookalike monitoring requires a valid domain.");
  }
  const rootLabels = root.split(".");
  const brand = rootLabels[0] ?? "";
  const suffix = rootLabels.slice(1).join(".");
  if (brand === "" || suffix === "" || rootLabels.length < 2) {
    throw new Error("Lookalike monitoring requires a valid domain.");
  }
  return { root, brand, suffix };
}

function fallbackRegistrableDomain(domain: string): string | null {
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  return labels.slice(-2).join(".");
}

function addWithSuffix(
  brand: string,
  suffix: string,
  targetRoot: string,
  candidates: Map<string, Set<LookalikeTechnique>>,
  technique: LookalikeTechnique,
): void {
  const candidate = toAsciiCandidate(`${brand}.${suffix}`);
  if (candidate === null || isSelfOrSubdomain(candidate, targetRoot)) return;
  const existing = candidates.get(candidate);
  if (existing === undefined) {
    candidates.set(candidate, new Set([technique]));
  } else {
    existing.add(technique);
  }
}

function isSelfOrSubdomain(candidate: string, targetRoot: string): boolean {
  return candidate === targetRoot || candidate.endsWith(`.${targetRoot}`);
}

function toAsciiCandidate(value: string): string | null {
  if (!isCandidateDomain(value)) return null;
  if (/^[\x20-\x7e]+$/u.test(value)) {
    const ascii = value.toLowerCase();
    return isAsciiCandidateDomain(ascii) ? ascii : null;
  }
  try {
    const ascii = new URL(`https://${value}`).hostname.toLowerCase().replace(/\.$/u, "");
    return ascii !== "" && isAsciiCandidateDomain(ascii) ? ascii : null;
  } catch {
    return null;
  }
}

function isAsciiCandidateDomain(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  return value.split(".").every((label) => {
    if (label.length === 0 || label.length > 63 || label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
    return /^[a-z0-9-]+$/u.test(label);
  });
}

function replaceAt(characters: readonly string[], index: number, replacement: string): string {
  return [...characters.slice(0, index), replacement, ...characters.slice(index + 1)].join("");
}

function removeAt(characters: readonly string[], index: number): string {
  return [...characters.slice(0, index), ...characters.slice(index + 1)].join("");
}

function insertAt(characters: readonly string[], index: number, insertion: string): string {
  return [...characters.slice(0, index), insertion, ...characters.slice(index)].join("");
}

function isCandidateDomain(value: string): boolean {
  if (value.length === 0 || value.length > 253 || /[\s/\\:@?#]/u.test(value)) {
    return false;
  }
  return value.split(".").every((label) => {
    if (label.length === 0 || label.length > 63 || label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
    return Array.from(label).every((character) => /[\p{L}\p{N}-]/u.test(character));
  });
}

function isDnsLabel(value: string): boolean {
  return value.length > 0 && value.length <= 63 && /^[a-z0-9-]+$/u.test(value);
}

function isAsciiAlphaNumeric(value: string): boolean {
  return /^[a-z0-9]$/u.test(value);
}

function boundedMax(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CANDIDATES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Lookalike permutation limit is invalid.");
  }
  return Math.min(value, DEFAULT_MAX_CANDIDATES);
}
