import { Button } from "@m7kni/ui";
import { ShieldCheckIcon, WarningIcon } from "@phosphor-icons/react";
import { useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { calloutClass } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";

export async function submitSpamCheck(file, request = defaultFetch) {
  if (!(file instanceof Blob) || file.size === 0) {
    throw new SpamCheckRequestError(
      "Choose a non-empty raw message first.",
      "invalid-request",
      400,
    );
  }

  let response;
  try {
    response = await request("/api/v1/spam-check", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": file.type || "message/rfc822",
      },
      body: file,
    });
  } catch {
    throw new SpamCheckRequestError(
      "The SpamCheck service is temporarily unavailable. No result was retained.",
      "internal-error",
      502,
    );
  }

  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    const code =
      body?.error?.code ?? (response.status === 429 ? "rate-limit-exceeded" : "internal-error");
    const message =
      typeof body?.error?.message === "string"
        ? body.error.message
        : response.status === 429
          ? "The SpamCheck service is rate limited right now. Try again later; no result was retained."
          : "The SpamCheck service could not process this message. No result was retained.";
    throw new SpamCheckRequestError(message, code, response.status);
  }

  if (!isSpamCheckResult(body.data)) {
    throw new SpamCheckRequestError(
      "The SpamCheck service returned an invalid result. No result was retained.",
      "internal-error",
      502,
    );
  }
  return body.data;
}

export class SpamCheckRequestError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = "SpamCheckRequestError";
    this.code = code;
    this.status = status;
  }
}

export function isSpamCheckResult(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.score === "number" &&
    Number.isFinite(value.score) &&
    typeof value.report === "string" &&
    Array.isArray(value.rules) &&
    value.rules.every(
      (rule) =>
        rule !== null &&
        typeof rule === "object" &&
        !Array.isArray(rule) &&
        (rule.name === null || (typeof rule.name === "string" && rule.name.trim() !== "")) &&
        typeof rule.score === "number" &&
        Number.isFinite(rule.score) &&
        typeof rule.description === "string",
    )
  );
}

export default function SpamCheckPage({ request = defaultFetch }) {
  const announce = useStatusAnnouncement();
  const [file, setFile] = useState(null);
  const [state, setState] = useState({ status: "idle", result: null, message: "" });

  function handleFileChange(event) {
    const nextFile = event.currentTarget.files?.[0] ?? null;
    setFile(nextFile);
    setState({ status: "idle", result: null, message: "" });
    if (nextFile !== null) announce(`Selected: ${nextFile.name || "raw message"}.`);
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (file === null || state.status === "loading") return;
    setState({ status: "loading", result: null, message: "" });
    announce("Checking message…");
    try {
      const result = await submitSpamCheck(file, request);
      setState({ status: "ready", result, message: "" });
      announce(`Spam check complete. Recorded score: ${result.score}.`);
    } catch (error) {
      setState({
        status: "error",
        result: null,
        message: error instanceof Error ? error.message : "The SpamCheck request failed.",
      });
    }
  }

  return (
    <section aria-label="Spam check" className="grid max-w-4xl gap-6" data-v2-findings="spam-check">
      <header className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Operator tool
        </p>
        <h1 className="text-lg font-semibold text-ink">Spam check</h1>
        <p className="text-sm text-ink-soft">
          Get a SpamAssassin score, the matched rules, and the full diagnostic report for one raw
          message.
        </p>
      </header>

      <section
        aria-label="Spam check privacy disclosure"
        className="grid gap-3 border-y border-border bg-surface px-6 py-5"
      >
        <div className="flex items-center gap-2">
          <ShieldCheckIcon aria-hidden="true" className="size-4 text-ink-muted" />
          <h2 className="text-md font-semibold text-ink">Before you upload</h2>
        </div>
        <div className="grid gap-2 text-sm text-ink-soft">
          <p>
            The raw message content will be sent to Postmark&apos;s SpamCheck API for this request.
            It is an operator-initiated check only; TrustHeader does not send messages
            automatically.
          </p>
          <p>
            TrustHeader retains neither the message nor the SpamCheck result beyond this browser
            session. Do not upload a message unless you accept sending its content to Postmark.
          </p>
        </div>
      </section>

      <form
        aria-label="Upload a raw message"
        className="grid gap-4 border-y border-border bg-surface px-6 py-5"
        onSubmit={handleSubmit}
      >
        <label className="grid gap-2" htmlFor="spam-check-file">
          <span className="text-sm font-medium text-ink">Raw message file</span>
          <input
            className="block w-full rounded-sm border border-border bg-raised px-3 py-2 text-sm text-ink file:mr-3 file:border-0 file:bg-transparent file:font-medium file:text-ink"
            id="spam-check-file"
            type="file"
            accept=".eml,message/rfc822,text/plain"
            onChange={handleFileChange}
          />
          <small className="text-xs text-ink-muted">
            Choose a raw .eml message. Nothing is sent when you choose a file.
          </small>
        </label>
        {file !== null ? (
          <p className="font-mono text-xs text-ink-soft">
            Selected: <strong className="font-medium text-ink">{file.name || "raw message"}</strong>
          </p>
        ) : null}
        <div>
          <Button type="submit" disabled={file === null || state.status === "loading"} size="sm">
            {state.status === "loading" ? "Checking message…" : "Analyze message"}
          </Button>
        </div>
      </form>

      {state.status === "error" ? (
        <section
          aria-label="Spam check error"
          className={calloutClass({ tone: "fail", className: "grid grid-cols-[auto_1fr] gap-3" })}
          role="alert"
        >
          <WarningIcon aria-hidden="true" className="mt-0.5 size-4 text-ink-muted" />
          <div>
            <h2 className="text-sm font-semibold text-ink">Spam check unavailable</h2>
            <p className="mt-1 text-sm text-ink-soft">{state.message}</p>
          </div>
        </section>
      ) : null}
      {state.status === "ready" && state.result !== null ? (
        <SpamCheckResult result={state.result} />
      ) : null}
    </section>
  );
}

export function SpamCheckResult({ result }) {
  return (
    <div className="grid gap-6" data-screen="spam-check-result">
      <section
        aria-label="SpamAssassin result"
        className="grid gap-3 border-y border-border bg-surface px-6 py-5"
        data-v2-finding="spam-check-score"
      >
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Finding
          </p>
          <h2 className="text-md font-semibold text-ink">SpamAssassin result</h2>
        </div>
        <p className="text-sm text-ink-soft">
          Recorded score:{" "}
          <strong className="font-mono text-lg font-medium text-ink" data-testid="spam-check-score">
            {result.score}
          </strong>
        </p>
      </section>
      <section
        aria-label="Matched SpamAssassin rules"
        className="border-y border-border bg-surface"
        data-v2-evidence="spam-check-rules"
      >
        <div className="border-b border-border px-6 py-3">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Evidence
          </p>
          <h2 className="text-md font-semibold text-ink">Matched SpamAssassin rules</h2>
        </div>
        {result.rules.length === 0 ? (
          <p className="px-6 py-4 text-sm text-ink-soft">No matched rules were returned.</p>
        ) : (
          <ul className="divide-y divide-border">
            {result.rules.map((rule, index) => (
              <li
                className="grid gap-1 px-6 py-4"
                key={`${rule.name ?? "unnamed"}:${rule.score}:${rule.description}:${index}`}
              >
                <div className="flex flex-wrap items-baseline gap-x-2">
                  {rule.name === null ? null : (
                    <strong className="font-mono text-sm font-medium text-ink">{rule.name}</strong>
                  )}
                  <span className="font-mono text-xs text-ink-muted">score {rule.score}</span>
                </div>
                <p className="text-sm text-ink-soft">{rule.description}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section
        aria-label="SpamAssassin long-form report"
        className="border-y border-border bg-surface"
        data-v2-evidence="spam-check-report"
      >
        <div className="border-b border-border px-6 py-3">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Evidence
          </p>
          <h2 className="text-md font-semibold text-ink">Long-form report</h2>
        </div>
        <pre className="overflow-x-auto px-6 py-4 font-mono text-xs leading-5 text-ink-soft">
          {result.report}
        </pre>
      </section>
      <section
        aria-label="Recommended next step"
        className={calloutClass()}
        data-v2-remediation="spam-check"
      >
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Recommended next step
        </p>
        <p className="mt-1 text-sm text-ink-soft">
          Review the score and evidence before changing a message or sending configuration. If rules
          are present, address their described signals, then analyze a fresh message.
        </p>
      </section>
    </div>
  );
}
