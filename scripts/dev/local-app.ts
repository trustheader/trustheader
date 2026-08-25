import { AccessTokenInvalidError, type AccessTokenVerifier } from "../../src/security/access";
import { AuthenticatedApiRateLimiter, handleAppRequest } from "../../src/workers/app";
import { localSeedResolverResponse } from "./local-seed-resolver";

const platformFetch = globalThis.fetch.bind(globalThis);

const localSeedResolverFetch: typeof fetch = (input, init) => {
  const response = localSeedResolverResponse(input);
  return response === null ? platformFetch(input, init) : Promise.resolve(response);
};

export { AuthenticatedApiRateLimiter };

type LocalAppEnvironment = Parameters<typeof handleAppRequest>[1] & {
  LOCAL_ACCESS_ASSERTION: string;
};

export function createLocalAccessTokenVerifier(
  expectedAssertion: string | undefined,
): AccessTokenVerifier {
  if (expectedAssertion === undefined || expectedAssertion.trim() === "") {
    throw new AccessTokenInvalidError();
  }
  return (token, config) => {
    if (token !== expectedAssertion) {
      return Promise.reject(new AccessTokenInvalidError());
    }
    return Promise.resolve({
      aud: config.audience,
      common_name: "local-seeded-admin",
      iss: config.issuer,
      exp: Math.floor(Date.now() / 1_000) + 300,
      type: "service_token",
    });
  };
}

export default {
  fetch(request, env) {
    return handleAppRequest(
      request,
      { ...env, DNS_RESOLVER_FETCH: localSeedResolverFetch },
      {
        verifyToken: createLocalAccessTokenVerifier(env.LOCAL_ACCESS_ASSERTION),
      },
    );
  },
} satisfies ExportedHandler<LocalAppEnvironment>;
