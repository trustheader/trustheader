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
export const untracedFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

let outboundFetch: typeof fetch = untracedFetch;

/**
 * Worker bundles install a request-aware wrapper here (see
 * src/observability/client-spans.ts) so outbound calls become CLIENT spans.
 * The browser bundle never installs one, and the OTLP exporter uses
 * `untracedFetch` so it never traces itself.
 */
export function installOutboundFetch(wrapper: typeof fetch): void {
  outboundFetch = wrapper;
}

export const defaultFetch: typeof fetch = (input, init) => outboundFetch(input, init);
