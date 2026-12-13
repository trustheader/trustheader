import { navigate } from "./routes.js";
import { Button, Skeleton } from "@m7kni/ui";
import { useEffect, useId, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { calloutClass } from "./shell-primitives.jsx";

export async function readJsonResponse(
  response,
  { fallbackError = undefined, invalidResponseError = undefined } = {},
) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok || body?.status !== "ok") {
    const serverMessage =
      typeof body?.error?.message === "string" && body.error.message.trim() !== ""
        ? body.error.message
        : null;
    if (serverMessage !== null) throw new Error(serverMessage);
    if (!response.ok) {
      throw new Error(fallbackError ?? `The request failed with ${String(response.status)}.`);
    }
    throw new Error(
      invalidResponseError ?? fallbackError ?? "The server returned an unexpected response.",
    );
  }
  return body;
}

/** @param {string} path
 * @param {RequestInit & {request?:typeof fetch, fallbackError?:string, invalidResponseError?:string}} [options] */
export async function fetchJson(
  path,
  {
    request = defaultFetch,
    signal = undefined,
    fallbackError = undefined,
    invalidResponseError = undefined,
    ...options
  } = {},
) {
  const incomingHeaders = options.headers;
  const headers = Array.isArray(incomingHeaders)
    ? Object.fromEntries(incomingHeaders)
    : incomingHeaders instanceof globalThis.Headers
      ? Object.fromEntries(incomingHeaders.entries())
      : { ...(incomingHeaders ?? {}) };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "accept")) {
    headers.accept = "application/json";
  }
  const response = await request(path, {
    ...options,
    headers,
    ...(signal === undefined ? {} : { signal }),
  });
  return readJsonResponse(response, { fallbackError, invalidResponseError });
}

export function useSurface(path) {
  const [retryToken, setRetryToken] = useState(0);
  const [state, setState] = useState(
    /** @type {{status:string,data?:any,detail?:string}} */ ({
      status: path === null ? "idle" : "loading",
    }),
  );
  useEffect(() => {
    if (path === null) {
      setState({ status: "idle" });
      return undefined;
    }
    const controller = new globalThis.AbortController();
    let ignore = false;
    setState({ status: "loading" });
    void fetchJson(path, { signal: controller.signal })
      .then((body) => {
        if (!ignore) setState({ status: "ready", data: body.data });
      })
      .catch((error) => {
        if (ignore || error?.name === "AbortError") return;
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "The surface could not be loaded.",
        });
      });
    return () => {
      ignore = true;
      controller.abort();
    };
  }, [path, retryToken]);
  return {
    ...state,
    retry: () => setRetryToken((current) => current + 1),
  };
}

export function SurfaceState({ state }) {
  return state.status === "error" ? (
    <SurfaceError detail={state.detail} onRetry={state.retry} />
  ) : (
    <SurfaceLoading count={4} label="Loading tenant-scoped product data" />
  );
}

export function SurfaceError({
  detail,
  onRetry = undefined,
  title = "This view could not be loaded",
}) {
  return (
    <section
      className={calloutClass({
        tone: "fail",
        className: "grid min-w-0 gap-2 text-sm text-ink-soft",
      })}
      role="alert"
    >
      <h2 className="text-md font-semibold text-ink">{title}</h2>
      <p className="m-0 break-words">{detail}</p>
      {typeof onRetry === "function" ? (
        <Button className="w-fit" aria-label="Try again to load this view" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </section>
  );
}

export function DomainSelection({ surface, path, policyDomain = null, state }) {
  if (state.status === "error") {
    return <SurfaceError detail={state.detail} onRetry={state.retry} />;
  }
  if (state.status !== "ready") {
    return <SurfaceLoading count={1} label="Loading monitored domains" />;
  }
  if (!isDomainList(state.data?.domains)) {
    return (
      <SurfaceError detail="The monitored domains response was invalid." onRetry={state.retry} />
    );
  }
  if (state.data.domains.length === 0) {
    return (
      <section
        className="grid min-w-0 gap-2 border-y border-border bg-surface px-6 py-4 text-sm text-ink-soft"
        role="status"
      >
        <h2 className="text-md font-semibold text-ink">No monitored domains yet</h2>
        <p>Add a monitored domain before viewing {surface.toLowerCase()}.</p>
        <a
          className="w-fit font-medium text-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          href="/domains/new"
        >
          Add a domain
        </a>
      </section>
    );
  }
  return (
    <DomainPicker
      surface={surface}
      path={path}
      policyDomain={policyDomain}
      domains={state.data.domains}
    />
  );
}

export function DomainPicker({ surface, path, policyDomain = null, domains }) {
  const id = useId();
  const [selected, setSelected] = useState(policyDomain ?? "");
  return (
    <form
      className="grid min-w-0 gap-2 border-b border-border pb-4 text-sm text-ink-soft"
      aria-label={`Choose a policy domain for ${surface}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (domains.some(({ domain }) => domain === selected))
          navigate(policyDomainHref(path, selected));
      }}
    >
      <label className="text-xs font-medium text-ink-muted" htmlFor={id}>
        Policy domain
      </label>
      <select
        id={id}
        className="h-7 min-h-0 w-full max-w-sm rounded-sm border border-border bg-surface px-2 py-0 text-sm text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        value={selected}
        onChange={(event) => setSelected(event.target.value)}
      >
        <option value="" disabled>
          Choose a monitored domain
        </option>
        {domains.map(({ domain }) => (
          <option key={domain} value={domain}>
            {domain}
          </option>
        ))}
      </select>
      <Button className="w-fit" type="submit">
        View this domain
      </Button>
      <p className="m-0">Only domains available to your authenticated tenant are listed here.</p>
    </form>
  );
}

function SurfaceLoading({ count, label }) {
  return (
    <section
      aria-busy="true"
      aria-label={label}
      className="grid min-h-36 w-full gap-3"
      role="status"
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: count }, (_, index) => (
        <Skeleton
          aria-hidden="true"
          className="min-h-36 w-full motion-reduce:animate-none"
          key={index}
        />
      ))}
    </section>
  );
}

export function policyDomainHref(path, domain) {
  return `${path}?policyDomain=${encodeURIComponent(domain)}`;
}

export function isDomainList(value) {
  return (
    Array.isArray(value) &&
    value.every(
      (domain) =>
        domain !== null &&
        typeof domain === "object" &&
        typeof domain.domain === "string" &&
        domain.domain.trim() !== "",
    )
  );
}

export function parameter(search, name) {
  const values = new globalThis.URLSearchParams(search).getAll(name);
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}
