/**
 * The global `fetch` must never be detached from `globalThis`. Storing it on
 * an object, destructuring it, or calling it through a parenthesised
 * expression loses the receiver, and workerd rejects the call at runtime with
 * "Illegal invocation: function called with incorrect `this` reference".
 *
 * Tests never catch this, because every test injects its own fetcher and a
 * plain function has no receiver requirement. The fault only appears in
 * production. Always fall back to this wrapper rather than to `fetch` itself.
 */
export const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
