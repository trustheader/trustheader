import {
  isDefinitiveRelayPreAcceptanceFailure,
  relayDeliveryFailureReason,
  RELAY_MESSAGE_LIMIT_BYTES,
} from "../features/relay";
import type {
  RelayControlAdmission,
  RelayControlCompletionInput,
  RelayControlProofAdmission,
} from "./relay-control";

interface RelayControlBinding {
  admit(input: unknown): Promise<RelayControlAdmission>;
  admitAggregateProof(input: unknown): Promise<RelayControlProofAdmission>;
  complete(
    input: RelayControlCompletionInput,
  ): Promise<{ readonly outcome: "completed" | "uncertain" }>;
}

export interface RelayWorkerEnvironment {
  readonly RELAY_CONTROL: RelayControlBinding;
  readonly EMAIL: Pick<SendEmail, "send">;
  /** Dedicated relay sender; never derived from dashboard notification config. */
  readonly RELAY_FROM_ADDRESS: string;
}

export default {
  fetch(request: Request, env: RelayWorkerEnvironment): Promise<Response> {
    return handleRelayRequest(request, env);
  },
} satisfies ExportedHandler<RelayWorkerEnvironment>;

/** Only the separate relay Worker calls this handler. */
export async function handleRelayRequest(
  request: Request,
  env: RelayWorkerEnvironment,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || (path !== "/v1/send" && path !== "/v1/proof/aggregate"))
    return new Response(null, { status: 404 });
  const presentedCredential = bearerCredential(request);
  if (presentedCredential === null) return rejected("rejected-authentication");
  if (path === "/v1/proof/aggregate") {
    const body = await readJson(request, RELAY_MESSAGE_LIMIT_BYTES);
    if (body === null || Object.keys(body).length !== 0) return invalidRequest();
    return handleProof(presentedCredential, env);
  }
  const body = await readJson(request, RELAY_MESSAGE_LIMIT_BYTES);
  if (body === null || !submission(body)) return invalidRequest();
  let admission: RelayControlAdmission;
  try {
    admission = await env.RELAY_CONTROL.admit({
      presentedCredential,
      from: body.from,
      to: body.to,
      subject: body.subject,
      text: body.text,
      relayFromAddress: env.RELAY_FROM_ADDRESS,
    });
  } catch {
    return unavailable();
  }
  return admission.outcome === "accepted" ? send(admission, env) : rejected(admission.outcome);
}

async function handleProof(
  presentedCredential: string,
  env: RelayWorkerEnvironment,
): Promise<Response> {
  let admission: RelayControlProofAdmission;
  try {
    admission = await env.RELAY_CONTROL.admitAggregateProof({
      presentedCredential,
      relayFromAddress: env.RELAY_FROM_ADDRESS,
    });
  } catch {
    return unavailable();
  }
  return admission.outcome === "accepted" ? send(admission, env) : rejected(admission.outcome);
}

async function send(
  admission: Extract<
    RelayControlAdmission | RelayControlProofAdmission,
    { readonly outcome: "accepted" }
  >,
  env: RelayWorkerEnvironment,
): Promise<Response> {
  let messageId: string;
  try {
    const result = await env.EMAIL.send({
      from: admission.grant.from,
      to: admission.grant.to,
      subject: admission.grant.subject,
      text: admission.grant.text,
      ...("attachment" in admission.grant
        ? {
            attachments: [
              {
                disposition: "attachment" as const,
                filename: admission.grant.attachment.filename,
                type: admission.grant.attachment.type,
                content: admission.grant.attachment.content,
              },
            ],
          }
        : {}),
    });
    if (typeof result.messageId !== "string" || result.messageId.trim() === "")
      return uncertain(admission.sendId);
    messageId = result.messageId;
  } catch (error) {
    const reason = relayDeliveryFailureReason(error);
    if (!isDefinitiveRelayPreAcceptanceFailure(reason)) return uncertain(admission.sendId);
    const completion = await complete(env, {
      grant: admission.grant,
      outcome: "delivery-failed",
      reason,
      providerMessageId: null,
    });
    return completion === "completed"
      ? definitiveDeliveryRejection(reason)
      : uncertain(admission.sendId);
  }
  const completion = await complete(env, {
    grant: admission.grant,
    outcome: "delivered",
    reason: "delivered",
    providerMessageId: messageId,
  });
  return completion === "completed"
    ? Response.json(
        {
          submitted: true,
          sendId: admission.sendId,
          providerAcceptance: "recorded",
        },
        { status: 202 },
      )
    : uncertain(admission.sendId);
}

async function complete(env: RelayWorkerEnvironment, input: RelayControlCompletionInput) {
  try {
    return (await env.RELAY_CONTROL.complete(input)).outcome;
  } catch {
    return "uncertain" as const;
  }
}

function rejected(
  outcome: Exclude<
    RelayControlAdmission["outcome"] | RelayControlProofAdmission["outcome"],
    "accepted"
  >,
): Response {
  if (outcome === "unavailable") return unavailable();
  const status =
    outcome === "rejected-authentication" ? 401 : outcome === "rejected-rate-limit" ? 429 : 400;
  return Response.json({ error: "relay-submission-rejected" }, { status });
}

function invalidRequest(): Response {
  return Response.json({ error: "invalid-request" }, { status: 400 });
}

function unavailable(): Response {
  return Response.json({ error: "relay-unavailable" }, { status: 503 });
}

function definitiveDeliveryRejection(
  reason: ReturnType<typeof relayDeliveryFailureReason>,
): Response {
  const status = reason === "email-rate-limited" || reason === "email-daily-limit" ? 429 : 422;
  return Response.json({ error: "relay-delivery-rejected", reason }, { status });
}

function uncertain(sendId: string): Response {
  return Response.json({ submitted: true, sendId, deliveryState: "uncertain" }, { status: 202 });
}

function bearerCredential(request: Request): string | null {
  const match = /^Bearer\s+(.+)$/iu.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

function submission(value: Record<string, unknown>): value is {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
} {
  return (
    Object.keys(value).sort().join(",") === "from,subject,text,to" &&
    typeof value.from === "string" &&
    typeof value.to === "string" &&
    typeof value.subject === "string" &&
    typeof value.text === "string"
  );
}

async function readJson(
  request: Request,
  maximum: number,
): Promise<Record<string, unknown> | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) return null;
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximum) return null;
      parts.push(part.value);
    }
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(concat(parts, length)),
    );
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function concat(parts: readonly Uint8Array[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
