export { AuthenticatedApiRateLimiter } from "../../src/coordination/authenticated-api-rate-limiter";

export default {
  fetch(): Response {
    return new Response("test worker");
  },
};
