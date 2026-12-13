import type { AuthenticatedApiRateLimiterNamespace } from "../api/rate-limit";
import type { TenantDatabase } from "../data/tenant";
import { createD1McpDataSource } from "../mcp/data-source";
import { getMcpPrompt, MCP_PROMPTS } from "../mcp/prompts";
import {
  acceptsMcpResponse,
  boundedRpcResult,
  boundedToolResult,
  configuredTenant,
  httpError,
  isJsonContentType,
  type JsonRpcRequest,
  jsonRpcRequest,
  LATEST_PROTOCOL_VERSION,
  MCP_MAX_REQUEST_BYTES,
  MCP_MAX_RESPONSE_BYTES,
  MCP_PATH,
  notificationResponse,
  paginateItems,
  parseListMethodCursor,
  readBoundedBody,
  record,
  rpcResponse,
  SUPPORTED_PROTOCOL_VERSIONS,
  toolError,
} from "../mcp/protocol";
import { MCP_RESOURCE_TEMPLATES, MCP_RESOURCES, readMcpResource } from "../mcp/resources";
import {
  emitMcpAuditLog,
  enforceMcpRateLimit,
  type McpAuditOutcome,
  type McpAuditSink,
  type McpRateLimitBinding,
  type McpRateLimitOptions,
} from "../mcp/security";
import {
  executeMcpTool,
  KNOWN_TOOL_NAMES,
  MCP_TOOLS,
  type McpDataSource,
  parseToolCall,
} from "../mcp/tools";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import { resolveStoreFirstSecret, type SecretStoreBinding } from "../security/access";
import { createOperationContext } from "../shared/logging";

export { MCP_MAX_REQUEST_BYTES, MCP_MAX_RESPONSE_BYTES };
export type { McpAuditSink, McpDataSource, McpRateLimitBinding, McpRateLimitOptions };

const LIST_METHOD_PAGE_SIZE = 50;
const encoder = new TextEncoder();

export interface McpEnvironment extends OtlpExportEnvironment {
  readonly DB?: TenantDatabase;
  readonly DEFAULT_TENANT_ID?: string;
  readonly REPORTING_DOMAIN?: string;
  readonly MCP_AUTH_TOKEN?: string;
  readonly MCP_AUTH_TOKEN_STORE?: SecretStoreBinding;
  readonly MCP_RATE_LIMITER?: McpRateLimitBinding | AuthenticatedApiRateLimiterNamespace;
  readonly AUTHENTICATED_API_RATE_LIMITER?: AuthenticatedApiRateLimiterNamespace;
}

export interface McpRequestOptions {
  readonly data?: McpDataSource;
  readonly rateLimit?: McpRateLimitOptions;
  readonly auditSink?: McpAuditSink;
  readonly now?: () => Date;
}

interface DispatchOutcome {
  readonly response: Response;
  readonly target: string | null;
  readonly outcome: McpAuditOutcome;
}

export async function handleMcpRequest(
  request: Request,
  env: McpEnvironment,
  options: McpRequestOptions = {},
): Promise<Response> {
  const startedAt = Date.now();
  const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
  const tenantId = configuredTenant(env.DEFAULT_TENANT_ID);

  const finish = (
    response: Response,
    method: string,
    target: string | null,
    outcome: McpAuditOutcome,
  ): Response => {
    emitMcpAuditLog(
      {
        correlationId: operation.correlationId,
        method,
        target,
        tenant: tenantId,
        httpStatus: response.status,
        outcome,
        latencyMs: Date.now() - startedAt,
        ...(options.now === undefined ? {} : { now: options.now }),
      },
      options.auditSink,
    );
    return response;
  };

  let configuredToken: string | undefined;
  try {
    configuredToken = await resolveStoreFirstSecret(env.MCP_AUTH_TOKEN_STORE, env.MCP_AUTH_TOKEN, {
      secretName: "MCP_AUTH_TOKEN",
      validate: (value) => value.trim() !== "",
    });
  } catch {
    return finish(
      httpError(503, -32000, "MCP authentication is unavailable"),
      "http",
      null,
      "unavailable",
    );
  }
  const authentication = await authenticate(request, configuredToken);
  if (authentication !== null) {
    return finish(
      authentication,
      "http",
      null,
      authentication.status === 503 ? "unavailable" : "unauthorized",
    );
  }

  const rateLimited = await enforceMcpRateLimit({
    request,
    tenantId,
    ...(env.MCP_RATE_LIMITER === undefined ? {} : { mcpRateLimiter: env.MCP_RATE_LIMITER }),
    ...(env.AUTHENTICATED_API_RATE_LIMITER === undefined
      ? {}
      : { authenticatedApiRateLimiter: env.AUTHENTICATED_API_RATE_LIMITER }),
    ...(options.rateLimit === undefined ? {} : { options: options.rateLimit }),
  });
  if (rateLimited !== null) {
    return finish(
      rateLimited,
      "http",
      null,
      rateLimited.status === 429 ? "rate-limited" : "unavailable",
    );
  }

  const url = new URL(request.url);
  if (url.pathname !== MCP_PATH || url.search !== "") {
    return finish(httpError(404, -32600, "Not found"), "http", null, "rejected");
  }
  if (request.method !== "POST") {
    return finish(
      httpError(405, -32600, "Only POST is supported", { Allow: "POST" }),
      "http",
      null,
      "rejected",
    );
  }
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return finish(
      httpError(415, -32600, "Content-Type must be application/json"),
      "http",
      null,
      "rejected",
    );
  }
  if (!acceptsMcpResponse(request.headers.get("accept"))) {
    return finish(
      httpError(406, -32600, "Accept must allow application/json"),
      "http",
      null,
      "rejected",
    );
  }
  const protocolVersion = request.headers.get("mcp-protocol-version") ?? "2025-03-26";
  if (!SUPPORTED_PROTOCOL_VERSIONS.has(protocolVersion)) {
    return finish(
      httpError(400, -32600, "Unsupported MCP protocol version"),
      "http",
      null,
      "rejected",
    );
  }

  const body = await readBoundedBody(request);
  if (body.kind === "too-large") {
    return finish(httpError(413, -32600, "Request body is too large"), "http", null, "rejected");
  }
  if (body.kind === "invalid") {
    return finish(httpError(400, -32700, "Parse error"), "http", null, "rejected");
  }

  let value: unknown;
  try {
    value = JSON.parse(body.text);
  } catch {
    return finish(httpError(400, -32700, "Parse error"), "http", null, "rejected");
  }
  const message = jsonRpcRequest(value);
  if (message === null) {
    return finish(httpError(400, -32600, "Invalid Request"), "http", null, "rejected");
  }
  if (message.id === undefined) {
    const response = notificationResponse(message.method);
    return finish(response, message.method, null, response.status === 202 ? "ok" : "rejected");
  }

  try {
    const dispatched = await dispatch({ ...message, id: message.id }, env, options);
    return finish(dispatched.response, message.method, dispatched.target, dispatched.outcome);
  } catch {
    return finish(
      rpcResponse(message.id, undefined, { code: -32603, message: "Internal error" }),
      message.method,
      null,
      "internal-error",
    );
  }
}

async function dispatch(
  message: JsonRpcRequest & { readonly id: string | number },
  env: McpEnvironment,
  options: McpRequestOptions,
): Promise<DispatchOutcome> {
  if (message.method === "initialize") {
    const params = record(message.params);
    const requested = params?.protocolVersion;
    if (typeof requested !== "string" || requested.length > 32) {
      return {
        response: rpcResponse(message.id, undefined, {
          code: -32602,
          message: "Invalid parameter 'protocolVersion': expected a protocol version string.",
        }),
        target: null,
        outcome: "rpc-error",
      };
    }
    return {
      response: rpcResponse(message.id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name: "dmarc-reporties", version: "1.0.0" },
      }),
      target: null,
      outcome: "ok",
    };
  }

  if (message.method === "ping") {
    return { response: rpcResponse(message.id, {}), target: null, outcome: "ok" };
  }

  if (message.method === "tools/list") {
    const cursor = parseListMethodCursor(message.params);
    if (!cursor.ok) {
      return {
        response: rpcResponse(message.id, undefined, { code: -32602, message: cursor.error }),
        target: null,
        outcome: "rpc-error",
      };
    }
    const page = paginateItems(MCP_TOOLS, { offset: cursor.value, limit: LIST_METHOD_PAGE_SIZE });
    return {
      response: rpcResponse(message.id, {
        tools: page.items,
        ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }),
      }),
      target: null,
      outcome: "ok",
    };
  }

  if (message.method === "resources/list") {
    const cursor = parseListMethodCursor(message.params);
    if (!cursor.ok) {
      return {
        response: rpcResponse(message.id, undefined, { code: -32602, message: cursor.error }),
        target: null,
        outcome: "rpc-error",
      };
    }
    const page = paginateItems(MCP_RESOURCES, {
      offset: cursor.value,
      limit: LIST_METHOD_PAGE_SIZE,
    });
    return {
      response: rpcResponse(message.id, {
        resources: page.items,
        ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }),
      }),
      target: null,
      outcome: "ok",
    };
  }

  if (message.method === "resources/templates/list") {
    const cursor = parseListMethodCursor(message.params);
    if (!cursor.ok) {
      return {
        response: rpcResponse(message.id, undefined, { code: -32602, message: cursor.error }),
        target: null,
        outcome: "rpc-error",
      };
    }
    const page = paginateItems(MCP_RESOURCE_TEMPLATES, {
      offset: cursor.value,
      limit: LIST_METHOD_PAGE_SIZE,
    });
    return {
      response: rpcResponse(message.id, {
        resourceTemplates: page.items,
        ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }),
      }),
      target: null,
      outcome: "ok",
    };
  }

  if (message.method === "resources/read") {
    const tenantId = configuredTenant(env.DEFAULT_TENANT_ID);
    if (tenantId === null) {
      return {
        response: rpcResponse(message.id, undefined, {
          code: -32000,
          message: "MCP tenant binding is not configured.",
        }),
        target: null,
        outcome: "rpc-error",
      };
    }
    const data = resolveDataSource(env, options);
    if (data === null) {
      return {
        response: rpcResponse(message.id, undefined, {
          code: -32000,
          message: "MCP data binding is not configured.",
        }),
        target: null,
        outcome: "rpc-error",
      };
    }
    const readResult = await readMcpResource(message.params, tenantId, data);
    if (!readResult.ok) {
      return {
        response: rpcResponse(message.id, undefined, {
          code: readResult.code,
          message: readResult.message,
        }),
        target: readResult.auditTarget,
        outcome: "rpc-error",
      };
    }
    const bounded = boundedRpcResult(message.id, readResult.result);
    return {
      response: bounded.response,
      target: readResult.auditTarget,
      outcome: bounded.isError ? "rpc-error" : "ok",
    };
  }

  if (message.method === "prompts/list") {
    const cursor = parseListMethodCursor(message.params);
    if (!cursor.ok) {
      return {
        response: rpcResponse(message.id, undefined, { code: -32602, message: cursor.error }),
        target: null,
        outcome: "rpc-error",
      };
    }
    const page = paginateItems(MCP_PROMPTS, {
      offset: cursor.value,
      limit: LIST_METHOD_PAGE_SIZE,
    });
    return {
      response: rpcResponse(message.id, {
        prompts: page.items,
        ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }),
      }),
      target: null,
      outcome: "ok",
    };
  }

  if (message.method === "prompts/get") {
    const promptResult = getMcpPrompt(message.params);
    if (!promptResult.ok) {
      return {
        response: rpcResponse(message.id, undefined, {
          code: promptResult.code,
          message: promptResult.message,
        }),
        target: promptResult.auditTarget,
        outcome: "rpc-error",
      };
    }
    const bounded = boundedRpcResult(message.id, promptResult.result);
    return {
      response: bounded.response,
      target: promptResult.auditTarget,
      outcome: bounded.isError ? "rpc-error" : "ok",
    };
  }

  if (message.method !== "tools/call") {
    return {
      response: rpcResponse(message.id, undefined, { code: -32601, message: "Method not found" }),
      target: null,
      outcome: "rpc-error",
    };
  }

  const call = parseToolCall(message.params);
  if (call === null) {
    return {
      response: toolError(
        message.id,
        "Invalid tool call: expected parameters 'name' and optional object 'arguments'.",
      ),
      target: null,
      outcome: "tool-error",
    };
  }
  const auditTarget = KNOWN_TOOL_NAMES.has(call.name) ? call.name : "unknown";
  const tenantId = configuredTenant(env.DEFAULT_TENANT_ID);
  if (tenantId === null) {
    return {
      response: toolError(message.id, "MCP tenant binding is not configured."),
      target: auditTarget,
      outcome: "tool-error",
    };
  }
  const data = resolveDataSource(env, options);
  if (data === null) {
    return {
      response: toolError(message.id, "MCP data binding is not configured."),
      target: auditTarget,
      outcome: "tool-error",
    };
  }
  const result = await executeMcpTool(call, tenantId, data);
  if (result === null) {
    return {
      response: toolError(message.id, "Unknown read-only tool."),
      target: auditTarget,
      outcome: "tool-error",
    };
  }
  if ("error" in result) {
    return {
      response: toolError(message.id, result.error),
      target: auditTarget,
      outcome: "tool-error",
    };
  }
  const bounded = boundedToolResult(message.id, result.value);
  return {
    response: bounded.response,
    target: auditTarget,
    outcome: bounded.isError ? "tool-error" : "ok",
  };
}

function resolveDataSource(env: McpEnvironment, options: McpRequestOptions): McpDataSource | null {
  if (options.data !== undefined) return options.data;
  if (env.DB === undefined) return null;
  return createD1McpDataSource(env.DB, {
    ...(env.REPORTING_DOMAIN === undefined ? {} : { reportingDomain: env.REPORTING_DOMAIN }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

async function authenticate(
  request: Request,
  configuredToken: string | undefined,
): Promise<Response | null> {
  const secret = configuredToken?.trim();
  if (secret === undefined || secret === "") {
    return httpError(503, -32000, "MCP authentication is unavailable");
  }
  const match = /^Bearer ([^\s]+)$/u.exec(request.headers.get("authorization") ?? "");
  const candidate = match?.[1] ?? "";
  if (!(await timingSafeEqual(candidate, secret))) {
    return httpError(401, -32001, "Unauthorized", { "WWW-Authenticate": "Bearer" });
  }
  return null;
}

async function timingSafeEqual(candidate: string, secret: string): Promise<boolean> {
  const candidateBytes = encoder.encode(candidate);
  const secretBytes = encoder.encode(secret);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?(left: ArrayBufferView, right: ArrayBufferView): boolean;
  };
  if (subtle.timingSafeEqual !== undefined) {
    const lengthsMatch = candidateBytes.byteLength === secretBytes.byteLength;
    return lengthsMatch
      ? subtle.timingSafeEqual(candidateBytes, secretBytes)
      : !subtle.timingSafeEqual(candidateBytes, candidateBytes);
  }

  // Node's Web Crypto test runtime does not yet expose the Workers primitive.
  // Hashing gives the fallback equal-width inputs and the XOR loop has no
  // data-dependent early return. Production Workers take the branch above.
  const [candidateHash, secretHash] = await Promise.all([
    subtle.digest("SHA-256", candidateBytes),
    subtle.digest("SHA-256", secretBytes),
  ]);
  const left = new Uint8Array(candidateHash);
  const right = new Uint8Array(secretHash);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export default {
  fetch(request, env, context): Promise<Response> {
    const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
    return observeDirectOtlp(
      {
        worker: "mcp",
        operation: "fetch",
        correlationId: operation.correlationId,
        httpMethod: request.method,
        environment: env,
        context,
      },
      (tracedEnv) => handleMcpRequest(request, tracedEnv),
    );
  },
} satisfies ExportedHandler<Cloudflare.McpEnv>;
