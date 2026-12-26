import { navigate } from "./routes.js";
import { Button, Skeleton } from "@m7kni/ui";
import { useEffect, useId, useMemo, useState } from "react";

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

/**
 * Reads one API path and resolves to its `data`. A response that is not ok, or whose data
 * `validate` refuses, rejects with the server's own message or else the caller's.
 *
 * @param {string} path
 * @param {RequestInit & {request?:typeof fetch, validate?:(data:any)=>boolean, fallbackError?:string, invalidResponseError?:string}} [options] */
export async function requestData(path, { validate = undefined, ...options } = {}) {
  const body = await fetchJson(path, options);
  if (validate !== undefined && !validate(body.data)) {
    throw new Error(
      options.invalidResponseError ??
        options.fallbackError ??
        "The server returned an unexpected response.",
    );
  }
  return body.data;
}

/**
 * Runs `load` when the component mounts, when `load` changes and on `retry`. A run that has been
 * replaced or unmounted is aborted and its answer is dropped, so data never shows under the wrong
 * `load`. Keep `load` stable with `useCallback`: each new function is a new read. Pass null for
 * nothing to load.
 *
 * `setData` shows data a write returned, without another read. It takes the data, or a function of the
 * data shown now.
 *
 * @param {((signal: AbortSignal) => Promise<any>) | null} load
 * @returns {{status:string, data?:any, detail?:string, retry:()=>void, setData:(data:any)=>void}} */
export function useLoad(load) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState(
    /** @type {{load:unknown, attempt:number, state:{status:string,data?:any,detail?:string}}|null} */ (
      null
    ),
  );
  useEffect(() => {
    if (load === null) return undefined;
    const controller = new globalThis.AbortController();
    const settle = (state) => {
      if (!controller.signal.aborted) setSettled({ load, attempt, state });
    };
    // A mount that React discards at once, as it does in development, never sends its read.
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void load(controller.signal).then(
        (data) => settle({ status: "ready", data }),
        (error) =>
          settle({
            status: "error",
            detail:
              error instanceof Error && error.message !== ""
                ? error.message
                : "The surface could not be loaded.",
          }),
      );
    });
    return () => controller.abort();
  }, [load, attempt]);

  const current = settled !== null && settled.load === load && settled.attempt === attempt;
  return {
    ...(load === null ? { status: "idle" } : current ? settled.state : { status: "loading" }),
    retry: () => setAttempt((value) => value + 1),
    setData: (data) =>
      setSettled((latest) =>
        latest?.load === load
          ? {
              ...latest,
              state: {
                status: "ready",
                data: typeof data === "function" ? data(latest.state.data) : data,
              },
            }
          : latest,
      ),
  };
}

/**
 * Reads a list a page at a time. `readPage(cursor, signal)` resolves to `{ items, nextCursor }`, and
 * the first page has a null cursor. Keep it stable, as for `useLoad`. `merge(shown, older)` joins an
 * older page to the items shown.
 *
 * An older page stops with its list, so it never joins a different one. If it fails, the items shown
 * stay and `loadMore` asks for it again.
 *
 * @param {((cursor: any, signal: AbortSignal | undefined) => Promise<{items:any[], nextCursor:any}>) | null} readPage
 * @param {(shown: any[], older: any[]) => any[]} merge */
export function usePagedLoad(readPage, merge) {
  const list = useLoad(
    useMemo(() => (readPage === null ? null : (signal) => readPage(null, signal)), [readPage]),
  );
  const [asked, setAsked] = useState(
    /** @type {{readPage:unknown, cursor:unknown, load:(signal:AbortSignal)=>Promise<void>}|null} */ (
      null
    ),
  );
  const cursor = list.data?.nextCursor ?? null;
  const older = useLoad(
    asked !== null && asked.readPage === readPage && asked.cursor === cursor ? asked.load : null,
  );
  return {
    ...list,
    loadingMore: older.status === "loading",
    loadMoreError: older.status === "error" ? older.detail : null,
    loadMore: () => {
      if (readPage === null || cursor === null || older.status === "loading") return;
      const { setData } = list;
      setAsked({
        readPage,
        cursor,
        load: async (signal) => {
          const page = await readPage(cursor, signal);
          if (signal.aborted) return;
          setData((shown) => ({
            items: merge(shown.items, page.items),
            nextCursor: page.nextCursor,
          }));
        },
      });
    },
  };
}

export function useSurface(path) {
  return useLoad(
    useMemo(() => (path === null ? null : (signal) => requestData(path, { signal })), [path]),
  );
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

/** The domain a page was opened for, in the form the API expects. */
export function pageDomain(domain) {
  const normalized = domain?.trim().toLowerCase() ?? "";
  if (normalized === "") throw new Error("The monitored domain is invalid.");
  return normalized;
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

export function reportingRangeDays(search) {
  const value = parameter(search, "rangeDays");
  return value === "7" ? 7 : value === "90" ? 90 : 30;
}

export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}
