// See processor.ts: entrypoints only. Publishes the self-hosted capability set to the dashboard.
import { SELFHOST_CAPABILITIES } from "../shared/instance-capabilities";
import {
  AuthenticatedApiRateLimiter,
  createAppHandler,
  MtaStsPublicationCoordinator,
} from "../workers/app";

export { AuthenticatedApiRateLimiter, MtaStsPublicationCoordinator };

export default createAppHandler({ capabilities: SELFHOST_CAPABILITIES });
