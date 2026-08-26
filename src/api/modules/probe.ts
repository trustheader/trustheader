import type { ApiRouteDescriptor } from "../routes";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/domains/:domain/probe" },
  { method: "POST", path: "/api/v1/domains/:domain/probe" },
];
