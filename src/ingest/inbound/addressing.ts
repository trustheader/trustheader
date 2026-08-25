const INBOUND_TOKEN = /^inbound-([a-f0-9]{48})@([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/;

export interface InboundRecipientIdentity {
  readonly token: string;
  readonly reportingDomain: string;
}

/** Parses only the frozen address shape. Tenant resolution is deliberately a separate, closed lookup. */
export function parseInboundRecipient(address: string): InboundRecipientIdentity | null {
  const match = INBOUND_TOKEN.exec(address.trim().toLowerCase());
  if (match === null) return null;
  const token = match[1];
  const reportingDomain = match[2];
  return token === undefined || reportingDomain === undefined ? null : { token, reportingDomain };
}
