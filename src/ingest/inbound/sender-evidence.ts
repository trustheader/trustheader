import type { DisplayNameMismatch, InboundSenderIdentity } from "./types";

const hmacPattern = /^[0-9a-f]{64}$/u;
const mailboxPattern = /^[^\s@<>]+@[^\s@<>]+$/u;

export async function inboundSenderHmac(address: string, secret: string): Promise<string> {
  const normalized = normalizedMailbox(address);
  if (normalized === null) throw new Error("inbound-sender-address-invalid");
  if (secret.length === 0) throw new Error("inbound-sender-hmac-key-unavailable");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(normalized));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function isInboundSenderHmac(value: unknown): value is string {
  return typeof value === "string" && hmacPattern.test(value);
}

export function parseHeaderFromIdentity(value: string | undefined): InboundSenderIdentity | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  let rawAddress = trimmed;
  let rawDisplayName = "";
  if (trimmed.endsWith(">")) {
    const openIndex = trimmed.lastIndexOf("<");
    if (openIndex !== -1) {
      const candidate = trimmed.slice(openIndex + 1, -1).trim();
      if (candidate.includes("<") || candidate.includes(">")) return null;
      rawAddress = candidate;
      rawDisplayName = trimmed.slice(0, openIndex).trim();
    }
  }
  const address = normalizedMailbox(rawAddress);
  if (address === null) return null;
  const displayName = rawDisplayName.replace(/^"|"$/gu, "").trim();
  return { address, displayName: displayName === "" ? null : displayName };
}

export function classifyDisplayNameMismatch(
  identity: InboundSenderIdentity | null,
): DisplayNameMismatch {
  if (identity === null) return "unassessable";
  if (identity.displayName === null) return "no-display-name";
  const display = identity.displayName.trim().toLowerCase();
  const localPart = identity.address.slice(0, identity.address.lastIndexOf("@"));
  if (display === identity.address || display === localPart) return "match";
  const claimedAddresses = display.split(/[\s<>(),;]+/u).filter(hasInteriorAtSign);
  if (claimedAddresses.length > 0) {
    return claimedAddresses.some((candidate) => normalizedMailbox(candidate) === identity.address)
      ? "match"
      : "mismatch";
  }
  return "unassessable";
}

function hasInteriorAtSign(token: string): boolean {
  const atIndex = token.indexOf("@", 1);
  return atIndex !== -1 && atIndex < token.length - 1;
}

function normalizedMailbox(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return normalized.length <= 320 && mailboxPattern.test(normalized) ? normalized : null;
}
