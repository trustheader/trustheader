import type { Resolver } from "../../../shared/resolver";
import { readTxtAnswer } from "../txt";

export interface TxtLookup {
  readonly name: string;
  readonly records: readonly string[];
  readonly responseCode: number;
}

export async function lookupTxt(resolver: Resolver, name: string): Promise<TxtLookup> {
  const normalized = normalizeDnsQueryName(name);
  if (normalized === null) {
    throw new Error("DNS TXT lookup name is invalid.");
  }
  const { records, responseCode } = readTxtAnswer(await resolver.query(normalized, "TXT"));
  return Object.freeze({ name: normalized, records: Object.freeze(records), responseCode });
}

export function normalizeDnsQueryName(name: string): string | null {
  const normalized = name.trim().replace(/\.$/, "").toLowerCase();
  if (normalized === "" || normalized.length > 253) return null;
  const labels = normalized.split(".");
  if (
    labels.some((label) => label.length === 0 || label.length > 63 || !/^[a-z0-9_-]+$/.test(label))
  ) {
    return null;
  }
  return normalized;
}
