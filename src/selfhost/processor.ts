// Self-hosted workerd rejects a module export that is not an entrypoint, so only the entrypoints of
// the processor Worker are re-exported.
export { default, TenantCoordinator } from "../workers/processor";
