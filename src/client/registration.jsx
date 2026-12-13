import { StatusWord } from "@m7kni/ui";
import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export async function loadRegistrations(request = defaultFetch, signal = undefined) {
  const response =
    signal === undefined
      ? await request("/api/v1/registration")
      : await request("/api/v1/registration", { signal });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error?.message ?? "Registration data is unavailable.");
  }
  if (
    body?.status !== "ok" ||
    !Array.isArray(body.data?.registrations) ||
    !body.data.registrations.every(
      (registration) =>
        registration !== null &&
        typeof registration === "object" &&
        Array.isArray(registration.lockCodes) &&
        Array.isArray(registration.nameservers),
    )
  )
    throw new Error("Registration data is invalid.");
  return body.data.registrations;
}

export function registrationRefreshOutcomeMessage(item) {
  if (item.refreshOutcome === "no-rdap-service") {
    return "No RDAP service is published for this TLD.";
  }
  if (item.refreshOutcome === "unavailable") {
    return "Registration refresh was unavailable.";
  }
  if (item.refreshOutcome === "permanent-failure") {
    return "The RDAP service returned a non-transient rejection.";
  }
  if (item.refreshOutcome === "not-found") {
    return "The RDAP service did not find this registration.";
  }
  if (item.refreshOutcome === "skipped") {
    return "Registration refresh was skipped because this scheduled run was truncated.";
  }
  if (item.refreshOutcome === "not-yet-observed") return "Registration has not yet been checked.";
  return "Registration refresh completed.";
}

export default function RegistrationPage({ request = defaultFetch }) {
  const [state, setState] = useState({
    registrations: [],
    error: "",
    loading: true,
  });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let active = true;
    const controller = new globalThis.AbortController();
    setState({ registrations: [], error: "", loading: true });
    void loadRegistrations(request, controller.signal).then(
      (registrations) => {
        if (active) setState({ registrations, error: "", loading: false });
      },
      (error) => {
        if (active && error?.name !== "AbortError") {
          setState({
            registrations: [],
            error:
              error instanceof Error && error.message
                ? error.message
                : "Registration data is unavailable.",
            loading: false,
          });
        }
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [request, retryToken]);

  return (
    <section
      aria-labelledby="registration-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="registration"
      data-v2-list="registration"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Monitoring
        </p>
        <h1 className="text-lg font-semibold text-ink" id="registration-heading">
          Registrations
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Registration state is observed from authoritative RDAP services. Delivery and availability
          are not guarantees.
        </p>
      </header>
      {state.loading ? <RouteLoadingState label="Loading registration state" /> : null}
      {state.error ? (
        <ErrorState
          title="Registration data could not load"
          action={
            <Button
              aria-label="Retry loading registration data"
              onClick={() => setRetryToken((current) => current + 1)}
            >
              Try again
            </Button>
          }
        >
          {state.error}
        </ErrorState>
      ) : null}
      {!state.loading && !state.error ? (
        <RegistrationView registrations={state.registrations} />
      ) : null}
    </section>
  );
}

export function RegistrationView({ registrations }) {
  if (registrations.length === 0) {
    return (
      <section className={calloutClass()} role="status">
        <h2 className="text-sm font-semibold text-ink">No registration data is available</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Registration observations appear after a monitored domain has been checked.
        </p>
      </section>
    );
  }

  return (
    <div
      aria-label="Registration portfolio"
      className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      role="region"
      tabIndex={0}
    >
      <table className="w-full min-w-[52rem] border-collapse text-sm text-ink-soft">
        <caption className="sr-only">Registration portfolio</caption>
        <thead className="text-left text-xs font-medium text-ink-muted">
          <tr>
            <th className={tableHeadFirstClass} scope="col">
              Domain
            </th>
            <th className={tableHeadClass} scope="col">
              Registration refresh
            </th>
            <th className={tableHeadClass} scope="col">
              Expiry
            </th>
            <th className={tableHeadClass} scope="col">
              Registrar locks
            </th>
            <th className={tableHeadClass} scope="col">
              Nameservers
            </th>
            <th className={tableHeadLastClass} scope="col">
              DNSSEC delegation
            </th>
          </tr>
        </thead>
        <tbody>
          {registrations.map((item) => (
            <tr className="border-t border-border align-top hover:bg-hover" key={item.domain}>
              <th
                className={tableCellFirstClass + " font-mono font-semibold wrap-anywhere"}
                scope="row"
              >
                <span>{item.domain}</span>
                {item.registrationDomain && item.registrationDomain !== item.domain ? (
                  <span className="mt-1 block text-xs font-normal text-ink-muted">
                    Parent registration: {item.registrationDomain}
                  </span>
                ) : null}
                <span className="mt-1 block text-xs font-normal text-ink-muted">
                  {item.noObservedMail === true
                    ? "No observed mail volume."
                    : "Observed mail volume is available."}
                </span>
              </th>
              <td className={tableCellClass}>
                <RegistrationStatus item={item} />
              </td>
              <td className={tableCellClass + " font-mono text-xs"}>
                {item.expiresAt == null ? (
                  "Not supplied by registry"
                ) : (
                  <Timestamp value={item.expiresAt} />
                )}
              </td>
              <td className={tableCellClass}>
                {item.lockCodes.length
                  ? item.lockCodes.join(", ")
                  : "No actionable lock codes observed"}
              </td>
              <td className={tableCellClass}>
                {item.nameservers.length ? item.nameservers.join(", ") : "Not supplied by registry"}
              </td>
              <td className={tableCellLastClass}>
                {item.delegationSigned === null
                  ? "Not supplied by registry"
                  : item.delegationSigned
                    ? "DS present"
                    : "No DS observed"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RegistrationStatus({ item }) {
  const note = registrationRefreshOutcomeMessage(item);
  if (item.refreshOutcome === "skipped" || item.refreshOutcome === "not-yet-observed") {
    return (
      <span className="inline-flex items-baseline gap-2">
        <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em] text-ink-muted">
          ○ {item.refreshOutcome === "skipped" ? "SKIPPED" : "UNOBSERVED"}
        </span>
        <span className="text-xs text-ink-muted">{note}</span>
      </span>
    );
  }
  return (
    <StatusWord
      data-v2-status-word="registration"
      note={note}
      status={
        item.refreshOutcome === "unavailable" ||
        item.refreshOutcome === "permanent-failure" ||
        item.refreshOutcome === "not-found"
          ? "fail"
          : item.refreshOutcome === "no-rdap-service"
            ? "warn"
            : "ok"
      }
    />
  );
}

const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableHeadFirstClass = tableHeadClass + " pl-6";
const tableHeadLastClass = tableHeadClass + " pr-6";
const tableCellClass = "h-9 px-2 py-3 text-sm text-ink";
const tableCellFirstClass = tableCellClass + " pl-6 text-left";
const tableCellLastClass = tableCellClass + " pr-6";
