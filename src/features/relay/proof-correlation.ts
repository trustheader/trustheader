import {
  admitRelayMessage,
  authenticateRelayCredential,
  type RelayAdmission,
  type RelayCredentialStore,
  type RelayMailGrant,
} from ".";

export const RELAY_PROOF_ATTACHMENT_LIMIT_BYTES = 8 * 1024;

export interface RelayAggregateProofGrant extends RelayMailGrant {
  readonly proofId: string;
  readonly expectedExternalReportId: string;
  readonly attachment: {
    readonly filename: string;
    readonly type: "application/xml";
    readonly content: string;
  };
}

export type RelayAggregateProofAdmission =
  | {
      readonly outcome: "accepted";
      readonly sendId: string;
      readonly grant: RelayAggregateProofGrant;
    }
  | Exclude<RelayAdmission, { readonly outcome: "accepted" }>
  | { readonly outcome: "unavailable"; readonly sendId: null };

/**
 * Produces a bounded, structurally valid RFC 9990 aggregate report only after
 * the ordinary credential policy has selected one fixed recipient. None of
 * the report identity, content, destination, or policy domain is caller input.
 */
export async function admitAggregateReportProof(input: {
  readonly store: RelayCredentialStore;
  readonly presentedCredential: string | null;
  readonly relayFromAddress: string;
  readonly now?: () => Date;
  readonly randomUUID?: () => string;
}): Promise<RelayAggregateProofAdmission> {
  const credential = await authenticateRelayCredential(input.store, input.presentedCredential);
  if (credential === null) return { outcome: "rejected-authentication", sendId: null };
  if (credential.envelopeAllowlist.length !== 1)
    return { outcome: "rejected-policy", sendId: null };

  const recipient = credential.envelopeAllowlist[0];
  if (recipient === undefined) return { outcome: "rejected-policy", sendId: null };
  const now = input.now ?? (() => new Date());
  const randomUUID = input.randomUUID ?? (() => crypto.randomUUID());
  const proofId = `proof-${randomUUID()}`;
  const expectedExternalReportId = `relay-${proofId}`;
  const at = now().toISOString();
  const attachment = aggregateXml({
    expectedExternalReportId,
    policyDomain: credential.fromDomain,
    at,
  });
  const admission = await admitRelayMessage({
    store: input.store,
    presentedCredential: input.presentedCredential,
    // The configured sender, not a caller-selected local part, satisfies the
    // credential domain policy. The grant preserves this exact sender.
    from: input.relayFromAddress,
    to: recipient,
    subject: "Aggregate report proof",
    text: "This is a generated aggregate-report proof.",
    relayFromAddress: input.relayFromAddress,
    now,
  });
  if (admission.outcome !== "accepted") return admission;
  try {
    await input.store.recordReportProof({
      tenantId: admission.grant.tenantId,
      proofId,
      sendId: admission.sendId,
      expectedExternalReportId,
      createdAt: at,
    });
  } catch {
    // Do not hand an uncorrelated proof to the sending Worker. The reservation
    // remains an auditable non-delivery; it never establishes provider or
    // receiver acceptance.
    return { outcome: "unavailable", sendId: null };
  }
  return {
    outcome: "accepted",
    sendId: admission.sendId,
    grant: Object.freeze({
      ...admission.grant,
      proofId,
      expectedExternalReportId,
      attachment: Object.freeze({
        filename: "aggregate-report-proof.xml",
        type: "application/xml",
        content: attachment,
      }),
    }),
  };
}

function aggregateXml(input: {
  readonly expectedExternalReportId: string;
  readonly policyDomain: string;
  readonly at: string;
}): string {
  const timestamp = Math.floor(new Date(input.at).getTime() / 1000);
  const domain = xml(input.policyDomain);
  const reportId = xml(input.expectedExternalReportId);
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">
  <version>1.0</version>
  <report_metadata>
    <org_name>Relay proof</org_name>
    <email>noreply@example.invalid</email>
    <report_id>${reportId}</report_id>
    <date_range><begin>${timestamp}</begin><end>${timestamp}</end></date_range>
  </report_metadata>
  <policy_published><domain>${domain}</domain><adkim>r</adkim><aspf>r</aspf><p>none</p><sp>none</sp><pct>100</pct><fo>0</fo></policy_published>
  <record>
    <row><source_ip>192.0.2.1</source_ip><count>1</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
    <identifiers><header_from>${domain}</header_from></identifiers>
    <auth_results><dkim><domain>${domain}</domain><result>pass</result></dkim><spf><domain>${domain}</domain><scope>mfrom</scope><result>pass</result></spf></auth_results>
  </record>
</feedback>`;
  if (new TextEncoder().encode(document).byteLength > RELAY_PROOF_ATTACHMENT_LIMIT_BYTES)
    throw new Error("relay report proof exceeds its fixed bound");
  return document;
}

function xml(value: string): string {
  return value.replace(/[<>&"']/gu, (character) => {
    return (
      { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[character] ??
      character
    );
  });
}
