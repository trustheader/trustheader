import type { ApiRouteDescriptor } from "../routes";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/domains/:domain/hosted-spf" },
  { method: "PUT", path: "/api/v1/domains/:domain/hosted-spf" },
  { method: "DELETE", path: "/api/v1/domains/:domain/hosted-spf" },
];
