/**
 * The Workers type bundle does not pull in @types/node, and this repository
 * deliberately keeps `types: []`. Request-scoped CLIENT span tracing needs only
 * AsyncLocalStorage, which workerd provides under the `nodejs_als` compatibility
 * flag, so declare just that surface.
 */
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}
