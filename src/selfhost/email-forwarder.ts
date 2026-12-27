// Optional Cloudflare Email Worker that forwards Email Routing messages to a self-hosted
// TrustHeader intake endpoint while enforcing the same raw-size and recipient-scope boundaries.

import {
  isDnsName,
  isRecipientWithinReportingDomain,
  normalizeDomain,
  parseRecipientEnvelopeAddress,
} from "../ingest/addressing";
import { readBoundedBytes, readBoundedResponseText } from "../shared/bounded-response";
import { defaultFetch } from "../shared/fetcher";
import { resolveIntakeByteLimit } from "./intake";

const MAX_ERROR_RESPONSE_BYTES = 4 * 1024;
const MAX_REJECTION_REASON_CHARS = 200;

export interface EmailForwarderEnvironment {
  readonly INTAKE_URL?: string;
  readonly INTAKE_TOKEN?: string;
  readonly REPORTING_DOMAIN?: string;
  readonly MAX_RAW_REPORT_BYTES?: string;
}

export interface ForwardableIntakeEmail {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export interface EmailForwarderOptions {
  readonly fetch?: typeof fetch;
  readonly allowInsecureHttp?: boolean;
}

function resolveIntakeEndpoint(rawUrl: string | undefined, allowInsecureHttp: boolean): URL | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.protocol !== "https:" && !(allowInsecureHttp && parsed.protocol === "http:")) {
    return null;
  }
  if (parsed.search !== "" || parsed.hash !== "") return null;
  const basePath = parsed.pathname.replace(/\/+$/u, "");
  parsed.pathname = basePath.endsWith("/intake") ? basePath : `${basePath}/intake`;
  return parsed;
}

function isRecipientInScope(recipientAddress: string, reportingDomain: string): boolean {
  const recipient = parseRecipientEnvelopeAddress(recipientAddress);
  const perZone =
    (recipient?.localPart === "reports" || recipient?.localPart === "dmarc") &&
    recipient.domain.includes(".") &&
    isDnsName(normalizeDomain(reportingDomain));
  return perZone || isRecipientWithinReportingDomain(recipientAddress, reportingDomain);
}

function sanitizeRejectionReason(raw: unknown): string {
  if (typeof raw !== "string") return "message rejected by intake";
  const cleaned = raw
    .replace(/[^\x20-\x7e]+/gu, " ")
    .trim()
    .slice(0, MAX_REJECTION_REASON_CHARS);
  return cleaned === "" ? "message rejected by intake" : cleaned;
}

async function rejectionReasonFromResponse(response: Response): Promise<string> {
  try {
    const text = await readBoundedResponseText(
      response,
      MAX_ERROR_RESPONSE_BYTES,
      "intake rejection body exceeded limit",
    );
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "reason" in parsed) {
      return sanitizeRejectionReason((parsed as { reason?: unknown }).reason);
    }
  } catch {
    // Use the closed fallback reason when the upstream rejection body is unreadable.
  }
  return "message rejected by intake";
}

/**
 * Creates a Cloudflare Email Worker handler that forwards raw messages to the
 * self-hosted `/intake` endpoint over HTTPS with Bearer authentication.
 */
export function createEmailForwarder(options: EmailForwarderOptions = {}) {
  const fetcher = options.fetch ?? defaultFetch;
  const allowInsecureHttp = options.allowInsecureHttp === true;

  return {
    async email(message: ForwardableIntakeEmail, env: EmailForwarderEnvironment): Promise<void> {
      const endpoint = resolveIntakeEndpoint(env.INTAKE_URL, allowInsecureHttp);
      const token = env.INTAKE_TOKEN?.trim();
      const maxBytes = resolveIntakeByteLimit(env.MAX_RAW_REPORT_BYTES);
      if (endpoint === null || !token || maxBytes === null) {
        throw new Error(
          "INTAKE_URL (https://), INTAKE_TOKEN, and any MAX_RAW_REPORT_BYTES must be valid.",
        );
      }

      const reportingDomain = env.REPORTING_DOMAIN?.trim();
      if (reportingDomain && !isRecipientInScope(message.to, reportingDomain)) {
        await message.raw.cancel().catch(() => undefined);
        message.setReject("recipient is outside the reporting domain");
        return;
      }

      if (!Number.isSafeInteger(message.rawSize) || message.rawSize < 0) {
        await message.raw.cancel().catch(() => undefined);
        message.setReject("invalid message size");
        return;
      }
      if (message.rawSize > maxBytes) {
        await message.raw.cancel().catch(() => undefined);
        message.setReject("message exceeds maximum intake size");
        return;
      }

      const bytes = await readBoundedBytes(message.raw, maxBytes);
      if (bytes === null) {
        message.setReject("message exceeds maximum intake size");
        return;
      }
      if (bytes.byteLength === 0) {
        message.setReject("empty message");
        return;
      }

      const target = new URL(endpoint.toString());
      target.searchParams.set("from", message.from);
      target.searchParams.set("to", message.to);

      const response = await fetcher(target.toString(), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "message/rfc822",
        },
        body: bytes,
        redirect: "error",
      });

      if (response.status === 202) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      if (response.status === 413) {
        await response.body?.cancel().catch(() => undefined);
        message.setReject("message exceeds maximum intake size");
        return;
      }
      if (response.status === 400) {
        await response.body?.cancel().catch(() => undefined);
        message.setReject("malformed message");
        return;
      }
      if (response.status === 422) {
        message.setReject(await rejectionReasonFromResponse(response));
        return;
      }
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`self-hosted intake returned temporary status ${String(response.status)}`);
    },
  };
}

const forwarder = createEmailForwarder();

export default {
  email(message: ForwardableIntakeEmail, env: EmailForwarderEnvironment): Promise<void> {
    return forwarder.email(message, env);
  },
};
