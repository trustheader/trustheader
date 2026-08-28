import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, LoadingState, Panel } from "./design-system.jsx";

export function useSurface(path) {
  const [retryToken, setRetryToken] = useState(0);
  const [state, setState] = useState({
    status: path === null ? "idle" : "loading",
  });
  useEffect(() => {
    if (path === null) {
      setState({ status: "idle" });
      return undefined;
    }
    const controller = new globalThis.AbortController();
    let ignore = false;
    setState({ status: "loading" });
    void defaultFetch(path, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || body?.status !== "ok") {
          throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
        }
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
    <LoadingState count={4} label="Loading tenant-scoped product data" />
  );
}

export function SurfaceError({ detail, onRetry = undefined }) {
  return (
    <ErrorState
      title="This view could not be loaded"
      action={
        typeof onRetry === "function" ? (
          <Button aria-label="Retry loading this view" onClick={onRetry}>
            Try again
          </Button>
        ) : null
      }
    >
      {detail}
    </ErrorState>
  );
}

export function DomainSelection({ surface, path, policyDomain = null, state }) {
  if (state.status === "error") {
    return <SurfaceError detail={state.detail} onRetry={state.retry} />;
  }
  if (state.status !== "ready") {
    return <LoadingState count={1} label="Loading monitored domains" />;
  }
  if (!isDomainList(state.data?.domains)) {
    return (
      <SurfaceError detail="The monitored domains response was invalid." onRetry={state.retry} />
    );
  }
  if (state.data.domains.length === 0) {
    return (
      <EmptyState
        title="No monitored domains yet"
        action={
          <Button as="a" href="/domains/new">
            Add a domain
          </Button>
        }
      >
        <p>Add a monitored domain before viewing {surface.toLowerCase()}.</p>
      </EmptyState>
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
  return (
    <Panel aria-label={`Choose a policy domain for ${surface}`}>
      <div className="panel-heading-row">
        <div>
          <p className="eyebrow">Policy domain</p>
          <h2>Choose a monitored domain</h2>
          <p>Only domains available to your authenticated tenant are listed here.</p>
        </div>
      </div>
      <ul>
        {domains.map(({ domain }) => (
          <li key={domain}>
            <Button
              as="a"
              aria-current={domain === policyDomain ? "page" : undefined}
              href={policyDomainHref(path, domain)}
              intent={domain === policyDomain ? "primary" : "secondary"}
            >
              {domain}
            </Button>
          </li>
        ))}
      </ul>
    </Panel>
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
