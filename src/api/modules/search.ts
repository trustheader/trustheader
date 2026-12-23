import { createD1SearchRepository, type SearchRepository } from "../../features/search/repository";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const SEARCH_PATH = "/api/v1/search";
export const routes = [
  { method: "GET", path: "/api/v1/search", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];
interface SearchModuleDependencies extends ApiHandlerDependencies {
  readonly search?: SearchRepository;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SEARCH_PATH) return null;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET")
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  if (hasRequestBody(request)) return apiError(400, "invalid-request", "Invalid request");
  if ([...url.searchParams.keys()].some((key) => key !== "q"))
    return apiError(400, "invalid-request", "Invalid request");
  const values = url.searchParams.getAll("q");
  const query = values.length === 1 ? (values[0]?.trim() ?? "") : "";
  if (
    query.length < 1 ||
    query.length > 128 ||
    [...query].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127;
    })
  )
    return apiError(400, "invalid-request", "Invalid request");
  const dependencies = context as SearchModuleDependencies;
  const repository =
    dependencies.search ??
    (context.accessEnvironment.DB === undefined
      ? undefined
      : createD1SearchRepository(context.accessEnvironment.DB));
  if (repository === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  try {
    return apiSuccess(await repository.search(context.tenantId, query));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}
