import { WorkerEntrypoint } from "cloudflare:workers";
import {
  admitRelayMessage,
  isDefinitiveRelayPreAcceptanceFailure,
  type RelayAdmission,
  type RelayDeliveryFailureReason,
  type RelayMailGrant,
} from "../features/relay";
import {
  admitAggregateReportProof,
  type RelayAggregateProofAdmission,
} from "../features/relay/proof-correlation";
import { createD1RelayCredentialStore } from "../features/relay/repository";

export interface RelayControlEnvironment {
  readonly DB?: D1Database;
}

export interface RelayControlAdmissionInput {
  readonly presentedCredential: string | null;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly relayFromAddress: string;
}

export type RelayControlAdmission =
  | RelayAdmission
  | { readonly outcome: "unavailable"; readonly sendId: null };
export type RelayControlProofAdmission = RelayAggregateProofAdmission;

export interface RelayControlCompletionInput {
  readonly grant: Pick<RelayMailGrant, "tenantId" | "sendId">;
  readonly outcome: "delivered" | "delivery-failed";
  readonly reason: "delivered" | RelayDeliveryFailureReason;
  readonly providerMessageId: string | null;
}

/**
 * Database and policy boundary for relay sending. It is intentionally not an
 * HTTP capability: only a configured service binding can invoke its RPCs.
 */
export default class RelayControlEntrypoint extends WorkerEntrypoint<RelayControlEnvironment> {
  fetch(_request: Request): Response {
    return new Response(null, { status: 404 });
  }

  async admit(input: unknown): Promise<RelayControlAdmission> {
    const request = admissionInput(input);
    const store = this.store();
    if (request === null) return { outcome: "rejected-policy", sendId: null };
    if (store === null) return { outcome: "unavailable", sendId: null };
    try {
      return await admitRelayMessage({ store, ...request });
    } catch {
      return { outcome: "unavailable", sendId: null };
    }
  }

  async admitAggregateProof(input: unknown): Promise<RelayControlProofAdmission> {
    const request = proofInput(input);
    const store = this.store();
    if (request === null) return { outcome: "rejected-policy", sendId: null };
    if (store === null) return { outcome: "unavailable", sendId: null };
    try {
      return await admitAggregateReportProof({ store, ...request });
    } catch {
      return { outcome: "unavailable", sendId: null };
    }
  }

  async complete(input: unknown): Promise<{ readonly outcome: "completed" | "uncertain" }> {
    const completion = completionInput(input);
    const store = this.store();
    if (completion === null || store === null) return { outcome: "uncertain" };
    try {
      await store.completeSend(
        completion.grant.tenantId,
        completion.grant.sendId,
        completion.outcome,
        completion.reason,
        new Date().toISOString(),
        completion.providerMessageId,
      );
      return { outcome: "completed" };
    } catch {
      return { outcome: "uncertain" };
    }
  }

  private store() {
    return this.env.DB === undefined ? null : createD1RelayCredentialStore(this.env.DB);
  }
}

function admissionInput(value: unknown): RelayControlAdmissionInput | null {
  if (!isObject(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "from,presentedCredential,relayFromAddress,subject,text,to") return null;
  return typeof value.presentedCredential === "string" || value.presentedCredential === null
    ? typeof value.from === "string" &&
      typeof value.to === "string" &&
      typeof value.subject === "string" &&
      typeof value.text === "string" &&
      typeof value.relayFromAddress === "string"
      ? {
          presentedCredential: value.presentedCredential,
          from: value.from,
          to: value.to,
          subject: value.subject,
          text: value.text,
          relayFromAddress: value.relayFromAddress,
        }
      : null
    : null;
}

function proofInput(value: unknown): {
  readonly presentedCredential: string | null;
  readonly relayFromAddress: string;
} | null {
  if (!isObject(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "presentedCredential,relayFromAddress") return null;
  return (typeof value.presentedCredential === "string" || value.presentedCredential === null) &&
    typeof value.relayFromAddress === "string"
    ? {
        presentedCredential: value.presentedCredential,
        relayFromAddress: value.relayFromAddress,
      }
    : null;
}

function completionInput(value: unknown): RelayControlCompletionInput | null {
  if (!isObject(value) || !isObject(value.grant)) return null;
  if (
    (value.outcome !== "delivered" && value.outcome !== "delivery-failed") ||
    typeof value.reason !== "string" ||
    (typeof value.providerMessageId !== "string" && value.providerMessageId !== null) ||
    typeof value.grant.tenantId !== "string" ||
    typeof value.grant.sendId !== "string"
  )
    return null;
  if (
    value.outcome === "delivered" &&
    (value.reason !== "delivered" || value.providerMessageId === null)
  )
    return null;
  if (
    value.outcome === "delivery-failed" &&
    (value.providerMessageId !== null ||
      !isRelayDeliveryFailureReason(value.reason) ||
      !isDefinitiveRelayPreAcceptanceFailure(value.reason))
  )
    return null;
  return {
    grant: { tenantId: value.grant.tenantId, sendId: value.grant.sendId },
    outcome: value.outcome,
    reason: value.reason as RelayControlCompletionInput["reason"],
    providerMessageId: value.providerMessageId,
  };
}

function isRelayDeliveryFailureReason(value: string): value is RelayDeliveryFailureReason {
  return [
    "email-configuration-rejected",
    "email-daily-limit",
    "email-delivery-failed",
    "email-provider-unavailable",
    "email-rate-limited",
    "email-recipient-not-allowed",
    "email-recipient-suppressed",
    "email-sender-not-available",
    "email-unknown-failure",
  ].includes(value as RelayDeliveryFailureReason);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
