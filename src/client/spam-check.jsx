import { useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, Panel } from "./design-system.jsx";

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
        typeof rule.name === "string" &&
        rule.name.trim() !== "" &&
        typeof rule.score === "number" &&
        Number.isFinite(rule.score) &&
        typeof rule.description === "string",
    )
  );
}

export default function SpamCheckPage({ request = defaultFetch }) {
  const [file, setFile] = useState(null);
  const [state, setState] = useState({ status: "idle", result: null, message: "" });

  function handleFileChange(event) {
    const nextFile = event.currentTarget.files?.[0] ?? null;
    setFile(nextFile);
    setState({ status: "idle", result: null, message: "" });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (file === null || state.status === "loading") return;
    setState({ status: "loading", result: null, message: "" });
    try {
      const result = await submitSpamCheck(file, request);
      setState({ status: "ready", result, message: "" });
    } catch (error) {
      setState({
        status: "error",
        result: null,
        message: error instanceof Error ? error.message : "The SpamCheck request failed.",
      });
    }
  }

  return (
    <section aria-label="Spam check">
      <p className="eyebrow">Operator tool</p>
      <h1>Spam check</h1>
      <p>
        Get a SpamAssassin score, the matched rules, and the full diagnostic report for one raw
        message.
      </p>

      <Panel aria-label="Spam check privacy disclosure">
        <h2>Before you upload</h2>
        <p>
          The raw message content will be sent to Postmark&apos;s SpamCheck API for this request. It
          is an operator-initiated check only; TrustHeader does not send messages automatically.
        </p>
        <p>
          TrustHeader retains neither the message nor the SpamCheck result beyond this browser
          session. Do not upload a message unless you accept sending its content to Postmark.
        </p>
      </Panel>

      <Panel as="form" aria-label="Upload a raw message" onSubmit={handleSubmit}>
        <label className="field" htmlFor="spam-check-file">
          <span>Raw message file</span>
          <input
            id="spam-check-file"
            type="file"
            accept=".eml,message/rfc822,text/plain"
            onChange={handleFileChange}
          />
          <small>Choose a raw .eml message. Nothing is sent when you choose a file.</small>
        </label>
        {file !== null ? (
          <p aria-live="polite">
            Selected: <strong>{file.name || "raw message"}</strong>
          </p>
        ) : null}
        <Button type="submit" disabled={file === null || state.status === "loading"}>
          {state.status === "loading" ? "Checking message…" : "Analyze message"}
        </Button>
      </Panel>

      {state.status === "error" ? (
        <Panel variant="warning" role="alert" aria-label="Spam check error">
          <h2>Spam check unavailable</h2>
          <p>{state.message}</p>
        </Panel>
      ) : null}
      {state.status === "ready" && state.result !== null ? (
        <SpamCheckResult result={state.result} />
      ) : null}
    </section>
  );
}

export function SpamCheckResult({ result }) {
  return (
    <div data-screen="spam-check-result">
      <Panel aria-label="SpamAssassin result">
        <h2>SpamAssassin result</h2>
        <p>
          <strong>Score:</strong> <span data-testid="spam-check-score">{result.score}</span>
        </p>
      </Panel>
      <Panel aria-label="Matched SpamAssassin rules">
        <h2>Matched rules</h2>
        {result.rules.length === 0 ? (
          <p>No matched rules were returned.</p>
        ) : (
          <ul>
            {result.rules.map((rule) => (
              <li key={`${rule.name}:${rule.score}`}>
                <strong>{rule.name}</strong> ({rule.score}): {rule.description}
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Panel aria-label="SpamAssassin long-form report">
        <h2>Long-form report</h2>
        <pre>{result.report}</pre>
      </Panel>
    </div>
  );
}
