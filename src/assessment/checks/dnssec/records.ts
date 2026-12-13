import { narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import type { Check, Finding } from "../../../shared/types";
import type { DnsResponse } from "../../../shared/resolver";

import { matchesDsDnskey, parseDnskey, parseDs, parseRrsig, parseWireMessage } from "./wire";

const check: Check = {
  id: "dnssec-records",
  category: "dnssec",
  severity: "warn",
  title: "DNSSEC chain records",
  rationale:
    "DNSSEC deployment needs a matching DS/DNSKEY chain and currently valid signatures, not only an AD bit.",
  remediation:
    "Publish matching DS and DNSKEY records and monitor signature validity before expiration.",
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    const ds = wire(await wireQuery(context, context.domain, "DS"));
    const keys = wire(await wireQuery(context, context.domain, "DNSKEY"));
    const signatures = wire(await wireQuery(context, context.domain, "RRSIG"));
    const apex = context.domain.replace(/\.$/, "").toLowerCase();
    const validatingServfail = ds.status === 2 || keys.status === 2 || signatures.status === 2;
    const effectiveDs =
      ds.status === 2 ? wire(await wireQuery(context, context.domain, "DS", true)) : ds;
    const effectiveKeys =
      keys.status === 2 ? wire(await wireQuery(context, context.domain, "DNSKEY", true)) : keys;
    const effectiveSignatures =
      signatures.status === 2
        ? wire(await wireQuery(context, context.domain, "RRSIG", true))
        : signatures;
    const dsRecords = effectiveDs.records
      .filter((record) => record.section === "answer")
      .map(parseDs)
      .filter((record): record is NonNullable<typeof record> => record !== null);
    const keyRecords = effectiveKeys.records
      .filter((record) => record.section === "answer")
      .map((record) => ({ record, key: parseDnskey(record) }))
      .filter(
        (
          value,
        ): value is {
          record: typeof value.record;
          key: NonNullable<typeof value.key>;
        } => value.key !== null,
      );
    const rrsigs = effectiveSignatures.records
      .filter((record) => record.section === "answer" && record.name === apex)
      .map(parseRrsig)
      .filter(
        (record): record is NonNullable<typeof record> =>
          record !== null && record.typeCovered === 48,
      );
    if (
      (ds.status === 2 && effectiveDs.status === 0 && dsRecords.length > 0) ||
      (keys.status === 2 && effectiveKeys.status === 0 && keyRecords.length > 0) ||
      (signatures.status === 2 && effectiveSignatures.status === 0 && rrsigs.length > 0)
    ) {
      return result(
        "fail",
        "Validating DNSSEC record queries returned SERVFAIL while CD=1 returned DNSSEC material; the DNSSEC chain is broken.",
      );
    }
    if (validatingServfail) {
      return result(
        "skipped",
        "DNSSEC lookup failed without a confirming checking-disabled answer.",
      );
    }
    if (dsRecords.length === 0 && keyRecords.length === 0 && rrsigs.length === 0) {
      return result("skipped", "DNSSEC is not deployed; omitted from scoring.");
    }
    if (dsRecords.length === 0 || keyRecords.length === 0 || rrsigs.length === 0) {
      return result(
        "warn",
        "DNSSEC chain material is incomplete (DS, DNSKEY, and RRSIG are all required).",
      );
    }
    if (context.now === undefined || context.dnssecExpiryWarningMs === undefined) {
      return result(
        "skipped",
        "Current time and DNSSEC signature-warning window are required to assess DNSSEC validity.",
      );
    }

    let matchedDs = false;
    let comparedDs = false;
    for (const delegation of dsRecords) {
      for (const key of keyRecords) {
        const match = await matchesDsDnskey(delegation, key.key, key.record.name);
        if (match !== null) {
          comparedDs = true;
          matchedDs ||= match;
        }
      }
    }
    if (comparedDs && !matchedDs) {
      return result(
        "fail",
        "No DS digest matches a published DNSKEY; the delegation may be stale after key rollover.",
      );
    }
    const nowSeconds = Math.floor(context.now / 1_000);
    const warningSeconds = context.dnssecExpiryWarningMs / 1_000;
    const expiring = rrsigs.some(
      (signature) =>
        signature.inception > nowSeconds ||
        signature.expiration <= nowSeconds ||
        signature.expiration - nowSeconds <= warningSeconds,
    );
    if (expiring) {
      return result(
        "warn",
        "An RRSIG is not yet valid, expired, or within the configured expiry-warning window.",
      );
    }
    if (!comparedDs) {
      return result(
        "skipped",
        "DNSSEC records found, but the DS digest type is unsupported so digest comparison is not assessable.",
      );
    }
    return result("pass", "DS/DNSKEY digest match and RRSIG timing are valid.");
  },
};

export default defineCheck(check);

async function wireQuery(
  context: ReturnType<typeof narrowAssessmentContext>,
  name: string,
  type: "DS" | "DNSKEY" | "RRSIG",
  checkingDisabled = false,
): Promise<DnsResponse> {
  return context.resolver.query(name, type, {
    dnssec: true,
    ...(checkingDisabled ? { checkingDisabled: true } : {}),
    transport: "wire",
  });
}

function wire(response: DnsResponse) {
  if (response.transport !== "wire") {
    throw new Error("Resolver did not return a wire DNS response");
  }
  return parseWireMessage(response.message);
}

function result(status: Finding["status"], detail: string): Finding {
  return {
    checkId: "dnssec-records",
    status,
    observed: null,
    expected: null,
    detail,
  };
}
