import {
  AccessTokenInvalidError,
  type AccessTokenVerifier,
} from '../../src/security/access';
import { handleAppRequest } from '../../src/workers/app';

type LocalAppEnvironment = Parameters<typeof handleAppRequest>[1] & {
  LOCAL_ACCESS_ASSERTION: string;
};

export function createLocalAccessTokenVerifier(
  expectedAssertion: string | undefined,
): AccessTokenVerifier {
  if (expectedAssertion === undefined || expectedAssertion.trim() === '') {
    throw new AccessTokenInvalidError();
  }
  return (token, config) => {
    if (token !== expectedAssertion) {
      return Promise.reject(new AccessTokenInvalidError());
    }
    return Promise.resolve({
      aud: config.audience,
      iss: config.issuer,
      exp: Math.floor(Date.now() / 1_000) + 300,
      type: 'service_token',
    });
  };
}

export default {
  fetch(request, env) {
    return handleAppRequest(request, env, {
      verifyToken: createLocalAccessTokenVerifier(env.LOCAL_ACCESS_ASSERTION),
    });
  },
} satisfies ExportedHandler<LocalAppEnvironment>;
