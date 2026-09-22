import type { AlertDispatchRequest } from "../alerting/engine";
import type { FrozenAlertDigest } from "../alerting/maintenance";
import {
  type AlertTemplateTrigger,
  NAMED_ALERT_TEMPLATE_IDENTIFIERS,
  type NamedAlertTemplate,
  triggerDesignedAlertTemplate,
} from "../alerting/template-trigger-harness";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";

export const TEMPLATE_TRIGGER_PATH = "/api/v1/alerts/template-trigger";

export interface VerifiedTemplateEmailDelivery {
  /** Bound server-side to the single verified email destination. */
  dispatch(event: AlertDispatchRequest): Promise<unknown>;
  /** Bound server-side to the single verified email destination. */
  deliverDigest(digest: FrozenAlertDigest): Promise<unknown>;
}

export interface TemplateTriggerEvent {
  readonly template: NamedAlertTemplate;
  readonly timestamp: string;
}

export interface TemplateTriggerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  /** Resolves persisted, real alert data; null means the template is unavailable. */
  readonly resolveTrigger: (template: NamedAlertTemplate) => Promise<AlertTemplateTrigger | null>;
  /** Resolves the verified destination internally and never exposes its address. */
  readonly resolveVerifiedEmailDelivery: () => Promise<VerifiedTemplateEmailDelivery>;
  /** Receives metadata only; recipient and rendered content are intentionally unavailable. */
  readonly log: (event: TemplateTriggerEvent) => void;
  readonly now?: () => Date;
}

export async function handleTemplateTriggerRequest(
  request: Request,
  dependencies: TemplateTriggerDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  const url = new URL(request.url);
  if (request.method !== "POST") return methodNotAllowed();
  if (
    url.pathname !== TEMPLATE_TRIGGER_PATH ||
    [...url.searchParams].length !== 0 ||
    hasRecipientOrTemplateHeader(request)
  ) {
    return invalidRequest();
  }

  const template = await parseNamedTemplate(request);
  if (template === null) return invalidRequest();

  try {
    const trigger = await dependencies.resolveTrigger(template);
    if (trigger === null) {
      return apiError(404, "resource-not-found", "Template data is unavailable");
    }
    const delivery = await dependencies.resolveVerifiedEmailDelivery();
    const receipt = await triggerDesignedAlertTemplate({
      template,
      trigger,
      dispatch: delivery.dispatch,
      deliverDigest: delivery.deliverDigest,
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    });
    dependencies.log({ template: receipt.template, timestamp: receipt.at });
    return apiSuccess({ template: receipt.template });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function parseNamedTemplate(request: Request): Promise<NamedAlertTemplate | null> {
  if (!isJson(request.headers.get("content-type")) || request.body === null) return null;
  try {
    const body: unknown = await request.json();
    if (!isRecord(body) || !hasExactKeys(body, ["template"]) || typeof body.template !== "string") {
      return null;
    }
    return isNamedTemplate(body.template) ? body.template : null;
  } catch {
    return null;
  }
}

function hasRecipientOrTemplateHeader(request: Request): boolean {
  for (const name of request.headers.keys()) {
    if (name === "template") return true;
    if (name.split(/[-_]/u).some(isRecipientField)) return true;
  }
  return false;
}

function isRecipientField(field: string): boolean {
  return (
    field === "to" ||
    field === "recipient" ||
    field === "destination" ||
    field === "email" ||
    field === "address"
  );
}

function isNamedTemplate(value: string): value is NamedAlertTemplate {
  return (NAMED_ALERT_TEMPLATE_IDENTIFIERS as readonly string[]).includes(value);
}

function isJson(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request is invalid");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
}
