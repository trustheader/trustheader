import { useEffect, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState } from "./design-system.jsx";

export async function loadRegistrations(request = defaultFetch) {
  const response = await request("/api/v1/registration");
  if (!response.ok) throw new Error("Registration data is unavailable.");
  const body = await response.json();
  if (body?.status !== "ok" || !Array.isArray(body.data?.registrations))
    throw new Error("Registration data is invalid.");
  return body.data.registrations;
}

export function registrationRefreshOutcomeMessage(item) {
  if (item.refreshOutcome === "no-rdap-service") {
    return "No RDAP service is published for this TLD.";
  }
  if (item.refreshOutcome === "unavailable") {
    return "Registration refresh was temporarily unavailable.";
  }
  if (item.refreshOutcome === "skipped") {
    return "Registration refresh was skipped because this scheduled run was truncated.";
  }
  if (item.refreshOutcome === "not-yet-observed") return "Registration has not yet been checked.";
  return "Registration refresh completed.";
}

export default function RegistrationPage({ request = defaultFetch }) {
  const [state, setState] = useState({ registrations: [], error: "", loading: true });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let active = true;
    setState({ registrations: [], error: "", loading: true });
    void loadRegistrations(request).then(
      (registrations) => {
        if (active) setState({ registrations, error: "", loading: false });
      },
      () => {
        if (active)
          setState({
            registrations: [],
            error: "Registration data is unavailable.",
            loading: false,
          });
      },
    );
    return () => {
      active = false;
    };
  }, [request, retryToken]);
  return (
    <section aria-label="Registrations">
      <h1>Registrations</h1>
      <p>
        Registration state is observed from authoritative RDAP services. Delivery and availability
        are not guarantees.
      </p>
      {state.loading ? <p role="status">Loading registration state…</p> : null}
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
        <ul aria-label="Registration portfolio">
          {state.registrations.map((item) => (
            <li key={item.domain}>
              <h2>{item.domain}</h2>
              <p>
                {item.noObservedMail === true
                  ? "No observed mail volume."
                  : "Observed mail volume is available."}
              </p>
              <dl>
                <dt>Registration refresh</dt>
                <dd>{registrationRefreshOutcomeMessage(item)}</dd>
                <dt>Expiry</dt>
                <dd>{item.expiresAt ?? "Not supplied by registry"}</dd>
                <dt>Registrar locks</dt>
                <dd>
                  {item.lockCodes.length
                    ? item.lockCodes.join(", ")
                    : "No actionable lock codes observed"}
                </dd>
                <dt>Nameservers</dt>
                <dd>
                  {item.nameservers.length
                    ? item.nameservers.join(", ")
                    : "Not supplied by registry"}
                </dd>
                <dt>DNSSEC delegation</dt>
                <dd>
                  {item.delegationSigned === null
                    ? "Not supplied by registry"
                    : item.delegationSigned
                      ? "DS present"
                      : "No DS observed"}
                </dd>
              </dl>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
