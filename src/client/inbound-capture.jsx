import { StatusWord } from "@m7kni/ui";
import { Timestamp } from "./presentation.jsx";
import { useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

const captureWindowPath = "/api/v1/inbound/capture-window";
const durations = [
  [60, "1 minute"],
  [300, "5 minutes"],
  [900, "15 minutes"],
  [3600, "60 minutes"],
];
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export default function InboundCaptureWindow({ request = defaultFetch }) {
  const [state, setState] = useState(
    /** @type {{status:string,retryable?:boolean,window?:{expiresAt:string},detail?:string}} */ ({
      status: "loading",
    }),
  );
  const [durationSeconds, setDurationSeconds] = useState(300);
  const [busy, setBusy] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void loadInboundCaptureWindow(request).then(
      (window) => active && setState({ status: "ready", window }),
      (error) =>
        active &&
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "Capture status is unavailable.",
          retryable: true,
        }),
    );
    return () => {
      active = false;
    };
  }, [request, retryToken]);

  useEffect(() => {
    if (state.status !== "ready" || state.window === null) return undefined;
    let active = true;
    const dispose = scheduleInboundCaptureWindowRefresh(
      state.window,
      request,
      (window) => {
        if (active) setState({ status: "ready", window });
      },
      (error) => {
        if (active) {
          setState({
            status: "error",
            detail: error instanceof Error ? error.message : "Capture status is unavailable.",
            retryable: true,
          });
        }
      },
    );
    return () => {
      active = false;
      dispose();
    };
  }, [request, state.status, state.window]);

  async function open() {
    setBusy(true);
    try {
      const result = await openInboundCaptureWindow(request, durationSeconds);
      if (!mounted.current) return;
      if (result.state === "conflict") {
        const window = await loadInboundCaptureWindow(request);
        if (mounted.current) setState({ status: "ready", window });
      } else {
        setState({ status: "ready", window: result });
      }
    } catch (error) {
      if (mounted.current) {
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "Capture window could not be opened.",
          retryable: true,
        });
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <section
      aria-label="Inbound structure capture"
      className="grid gap-4 border-y border-border bg-surface px-6 py-4"
    >
      <div>
        <h2 className="text-sm font-semibold text-ink">Temporary structure capture</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Opens a server-timed window for bounded header structure only. It never retains message
          bodies, subjects, addresses, or header values.
        </p>
      </div>
      <InboundCaptureWindowState
        state={state}
        durationSeconds={durationSeconds}
        onDurationChange={(event) => setDurationSeconds(Number(event.target.value))}
        onOpen={open}
        onRetry={() => {
          setState({ status: "loading" });
          setRetryToken((current) => current + 1);
        }}
        busy={busy}
      />
    </section>
  );
}

export function InboundCaptureWindowState({
  state,
  durationSeconds,
  onDurationChange,
  onOpen,
  onRetry,
  busy,
}) {
  return (
    <>
      {state.status === "loading" ? <RouteLoadingState label="Loading capture status" /> : null}
      {state.status === "error" ? (
        <ErrorState
          action={
            state.retryable ? (
              <Button aria-label="Try again to load capture status" onClick={onRetry} type="button">
                Try again
              </Button>
            ) : null
          }
          title="Capture window unavailable"
        >
          {state.detail}
        </ErrorState>
      ) : null}
      {state.status === "ready" && state.window !== null ? (
        <p className="font-mono text-xs text-warn" data-inbound-capture-window="active">
          <StatusWord status="warn" warning="age" label="Active until" />{" "}
          <Timestamp value={state.window.expiresAt} />
        </p>
      ) : null}
      {state.status === "ready" && state.window === null ? (
        <div className="grid gap-3">
          <label
            className="grid gap-1 text-sm font-medium text-ink"
            htmlFor="inbound-capture-duration"
          >
            <span>Capture duration</span>
            <select
              className="h-7 min-h-0 w-full border border-border bg-surface px-2 py-0 font-mono text-xs text-ink"
              id="inbound-capture-duration"
              onChange={onDurationChange}
              value={durationSeconds}
            >
              {durations.map(([seconds, label]) => (
                <option key={seconds} value={seconds}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Button disabled={busy} onClick={onOpen} type="button">
            {busy ? "Opening capture window…" : "Open capture window"}
          </Button>
        </div>
      ) : null}
    </>
  );
}

export async function loadInboundCaptureWindow(request = defaultFetch) {
  const response = await request(captureWindowPath, { headers: { accept: "application/json" } });
  const body = await response.json().catch(() => null);
  if (response.status !== 200 || response.ok !== true) {
    throw new Error(body?.error?.message ?? "Capture status is unavailable.");
  }
  const window = captureWindowResponse(body);
  if (window === undefined) {
    throw new Error(body?.error?.message ?? "Capture status is unavailable.");
  }
  return window;
}

export async function openInboundCaptureWindow(request = defaultFetch, durationSeconds = 300) {
  const response = await request(captureWindowPath, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ durationSeconds }),
  });
  const body = await response.json().catch(() => null);
  if (response.status === 200 && response.ok === true) {
    const window = captureWindowOpenResponse(body);
    if (window?.state === "active") return window;
    throw new Error(body?.error?.message ?? "Capture window could not be opened.");
  }
  if (response.status === 409) {
    const conflict = captureWindowConflictResponse(body);
    if (conflict !== undefined) return conflict;
  }
  throw new Error(body?.error?.message ?? "Capture window could not be opened.");
}

export function captureWindowResponse(value) {
  const data = value?.status === "ok" ? value.data : undefined;
  if (!isRecord(data) || !("window" in data)) return undefined;
  const window = data.window;
  if (window === null) return null;
  return activeCaptureWindow(window);
}

export function scheduleInboundCaptureWindowRefresh(window, request, onReady, onError) {
  let active = true;
  const expiresAt = Date.parse(window.expiresAt);
  const delay = Number.isFinite(expiresAt)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, expiresAt - Date.now()))
    : MIN_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (!active) return;
    void loadInboundCaptureWindow(request).then(
      (next) => {
        if (active) onReady(next);
      },
      (error) => {
        if (active) onError(error);
      },
    );
  }, delay);
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

function captureWindowOpenResponse(value) {
  const data = value?.status === "ok" ? value.data : undefined;
  return isRecord(data) ? activeCaptureWindow(data) : undefined;
}

function captureWindowConflictResponse(value) {
  const data = value?.status === "ok" ? value.data : undefined;
  return isRecord(data) && data.state === "conflict" ? { state: "conflict" } : undefined;
}

function activeCaptureWindow(value) {
  if (
    !isRecord(value) ||
    value.state !== "active" ||
    !parseableDate(value.openedAt) ||
    !parseableDate(value.expiresAt)
  ) {
    return undefined;
  }
  return value;
}

function parseableDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
