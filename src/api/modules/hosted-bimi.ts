import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const routes: readonly ApiRouteDescriptor[] = [];

export async function handle(
  _request: Request,
  _context: ApiHandlerDependencies,
): Promise<Response | null> {
  return null;
}
