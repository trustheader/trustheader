import { parseSpfRecord, type SpfMechanism } from "../../assessment/checks/spf/parser";
import { readTxtAnswer } from "../../assessment/checks/txt";
import type { Resolver } from "../../shared/resolver";
import { HostedSpfValidationError, packHostedSpfCidrs } from ".";

function reject(reason: string): never {
  throw new HostedSpfValidationError(reason);
}

// Replace only positive, enumerable terms. A dynamic provider stays intact at
// its original position, so its macros still run in the provider's context.
export async function resolveHostedSpf(
  resolver: Resolver,
  domain: string,
  target: string,
  active: { parent_spf_before: string; parent_spf_after: string } | null,
) {
  let budget = 64;
  const evidence: string[] = [];
  const snapshots = new Map<string, string>();
  async function record(name: string) {
    if (--budget < 0) reject("SPF graph exceeds resolution budget");
    const cached = snapshots.get(name);
    if (cached !== undefined) return cached;
    const records = readTxtAnswer(await resolver.query(name, "TXT")).records.filter((r) =>
      /^v=spf1(?: |$)/iu.test(r),
    );
    if (records.length !== 1 || !records[0]) reject("Expected exactly one SPF record");
    snapshots.set(name, records[0]);
    evidence.push(name, records[0]);
    return records[0];
  }
  function parse(value: string) {
    const parsed = parseSpfRecord(value);
    if (!parsed.ok) reject(parsed.error);
    return parsed.record;
  }
  async function addresses(name: string, type: "MX" | "A" | "AAAA") {
    if (--budget < 0) reject("SPF graph exceeds resolution budget");
    const result = await resolver.query(name, type);
    if (result.transport !== "json" || result.message.Status !== 0 || result.message.TC)
      reject("Inconclusive SPF address lookup");
    const data = (result.message.Answer ?? [])
      .filter((r) => r.type === { MX: 15, A: 1, AAAA: 28 }[type])
      .map((r) => r.data)
      .sort();
    if (data.length > 10) reject("SPF address limit exceeded");
    evidence.push(name, type, ...data);
    return data;
  }
  async function expand(
    term: SpfMechanism,
    owner: string,
    path: Set<string>,
  ): Promise<string[] | null> {
    if (term.hasMacro || term.qualifier !== "+") return null;
    if (term.network) return [term.network + "/" + String(term.cidr4 ?? term.cidr6)];
    const name = term.domainSpec ?? owner;
    if (term.kind === "include") return provider(name, path);
    if (term.kind !== "a" && term.kind !== "mx") return null;
    const hosts =
      term.kind === "a"
        ? [name]
        : (await addresses(name, "MX")).map((mx) => mx.replace(/^\d+\s+/u, "").replace(/\.$/u, ""));
    const output: string[] = [];
    for (const host of hosts) {
      for (const ip of await addresses(host, "A")) output.push(ip + "/" + String(term.cidr4 ?? 32));
      for (const ip of await addresses(host, "AAAA"))
        output.push(ip + "/" + String(term.cidr6 ?? 128));
    }
    if (!output.length) reject("SPF address lookup returned no ranges");
    return output;
  }
  async function provider(rawName: string, path: Set<string>): Promise<string[] | null> {
    const name = rawName.toLowerCase().replace(/\.$/u, "");
    if (path.has(name) || name === target) reject("SPF dependency cycle");
    const next = new Set(path).add(name);
    const parsed = parse(await record(name));
    if (parsed.hasMacro) return null;
    const output: string[] = [];
    for (const term of parsed.mechanisms) {
      if (term.kind === "all") {
        if (term.qualifier === "+" || term !== parsed.mechanisms.at(-1))
          reject("Unsafe SPF provider terminal");
        return output;
      }
      const ranges = await expand(term, name, next);
      if (!ranges) return null;
      output.push(...ranges);
    }
    const redirect = parsed.modifiers.find((m) => m.name === "redirect");
    if (redirect) {
      const ranges = await provider(redirect.value, next);
      if (!ranges) return null;
      output.push(...ranges);
    }
    return output;
  }

  // Count the full retained subtree, even when expansion stopped at its first
  // dynamic term. Repeated references cost one traversal each, using the same TXT snapshot.
  let retained = 0;
  async function countRetained(
    term: SpfMechanism | { kind: "redirect"; domainSpec: string; hasMacro: boolean },
    path: Set<string>,
  ): Promise<void> {
    if (term.kind === "ip4" || term.kind === "ip6" || term.kind === "all") return;
    if (++retained > 9) reject("SPF lookup limit exceeded");
    if (term.kind !== "include" && term.kind !== "redirect") return;
    if (term.hasMacro || !term.domainSpec) reject("SPF dependency has an unbounded lookup cost");
    const name = term.domainSpec.toLowerCase().replace(/\.$/u, "");
    if (path.has(name) || name === target) reject("SPF dependency cycle");
    const next = new Set(path).add(name);
    const parsed = parse(await record(name));
    for (const child of parsed.mechanisms) {
      if (child.kind === "all") return;
      await countRetained(child, next);
    }
    const redirect = parsed.modifiers.find((m) => m.name === "redirect");
    if (redirect)
      await countRetained(
        { kind: "redirect", domainSpec: redirect.value, hasMacro: redirect.hasMacro },
        next,
      );
  }
  const current = await record(domain);
  if (active && current !== active.parent_spf_after && current !== active.parent_spf_before)
    reject("Parent SPF has drifted");
  const before = active?.parent_spf_before ?? current;
  const root = parse(before);
  if (
    root.mechanisms.at(-1)?.kind !== "all" ||
    root.mechanisms.at(-1)?.qualifier === "+" ||
    root.modifiers.length ||
    root.mechanisms.some((t) => t.kind === "all" && t !== root.mechanisms.at(-1))
  )
    reject("Automatic SPF requires a terminal all");
  const terms = ["v=spf1"],
    cidrs = new Set<string>();

  for (const term of root.mechanisms) {
    if (term.kind !== "all" && term.qualifier !== "+") reject("Cannot reorder qualified SPF terms");
    const ranges = await expand(term, domain, new Set([domain]));
    if (!ranges || !ranges.length) {
      terms.push(term.raw);
      await countRetained(term, new Set([domain]));
      continue;
    }
    if (!cidrs.size) terms.push("include:" + target);
    for (const range of ranges) {
      const canonical = packHostedSpfCidrs([range]).sourceCidrs[0];
      if (canonical) cidrs.add(canonical);
    }
  }

  const after = terms.join(" ");
  if (active && active.parent_spf_after !== after)
    reject("Refresh needs a new parent SPF proposal");
  const packed = packHostedSpfCidrs([...cidrs]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(evidence)),
  );
  return {
    packed,
    proposal: { before, after },
    proof: {
      lookupCountBefore: retained,
      lookupCountAfter: retained + 1,
      voidLookupCount: 0,
      graphProofSha256: Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
    },
  };
}
