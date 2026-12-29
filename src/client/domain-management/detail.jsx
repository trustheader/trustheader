import { buttonVariants, cn } from "@m7kni/ui";
import { ArrowsClockwiseIcon, TrashIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { closeAlertDialog } from "../alert-dialog.jsx";
import { CopyButton } from "../copy-button.jsx";
import { DmarcRecordEditor } from "../dmarc-editor.jsx";
import { extractObservedDmarcRecord } from "../dmarc-editor-model.ts";

import { recommendationDisplayText, recordsCopy } from "../../shared/operator-copy.ts";
import { MTASTS_PROMOTION_CONTROL_ID } from "../domain-sections.js";
import { isCapabilityUnavailable, useInstanceCapabilities } from "../instance-capabilities.jsx";
import { formatOperatorTimestamp } from "../presentation.jsx";
import { Button } from "../shell-primitives.jsx";
import {
  canApplyDomainChange,
  copyValueForRecord,
  externalAuthorizationCopy,
  hasDomainChanges,
  isMtastsInitialState,
  isMtastsPreview,
  modeDetails,
  statusCopy,
  verificationCopy,
} from "./model.js";
import { SendingIntentConfirmation, SendingIntentSuggestion } from "./intent.jsx";

// Keep disabled record actions readable while an edit or confirmation is pending.
const actionClass = cn(
  buttonVariants({ variant: "outline" }),
  "disabled:not-aria-busy:text-ink-muted",
);
const controlClass =
  "min-h-9 w-full rounded-md border border-strong bg-raised px-3 py-2 text-md text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";

function openFromTrigger(open) {
  return (event) => {
    // A pointer click does not focus buttons in every browser. Native close restores this focus.
    event.currentTarget.focus();
    open();
  };
}

function focusLinkedMtastsPromotion(button) {
  // The stored policy loads after navigation, so the fragment target may not exist on page load.
  if (button && button.ownerDocument.defaultView?.location.hash === `#${button.id}`) {
    button.focus();
  }
}

function AlertDialog({ children, busy = false, onClose = () => {}, className = "", ...props }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return undefined;
    if (typeof dialog.showModal === "function" && !dialog.open) {
      dialog.showModal();
    }
    dialog.querySelector("[data-dialog-initial-focus]")?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      aria-modal="true"
      className={`m-auto w-[calc(100%_-_2rem)] max-w-lg border border-strong bg-raised p-5 text-ink shadow-sm backdrop:bg-inverse/20 ${className}`.trim()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) closeAlertDialog(event, onClose);
      }}
      ref={ref}
      role="alertdialog"
      tabIndex={-1}
      {...props}
    >
      {children}
    </dialog>
  );
}
export function ExternalAuthorizationNotice({
  health,
  requiredRecords = [],
  observedMessageCount,
  publication,
}) {
  const capabilities = useInstanceCapabilities();
  const dnsPublicationUnavailable = isCapabilityUnavailable(capabilities, "dns_publication");
  const authorization = health?.externalAuthorization;
  if (
    authorization === undefined ||
    authorization.status === "not-required" ||
    authorization.status === "published"
  )
    return null;
  const providerPublished = ["published", "already-published"].includes(publication?.status);
  if (
    !dnsPublicationUnavailable &&
    (providerPublished || ["denied", "unavailable"].includes(publication?.status))
  ) {
    return (
      <aside className="border-s-2 border-warn bg-surface p-4" role="status">
        <h3>
          {providerPublished
            ? "Published by the platform"
            : publication.status === "denied"
              ? "Publication was denied"
              : "Publication is unavailable"}
        </h3>
        <p>
          {providerPublished
            ? "DNS propagation is not yet confirmed. The platform manages this authorisation record; do not publish it yourself."
            : "The platform could not publish this authorisation record. Contact the platform administrator; do not publish it yourself."}
        </p>
        <p>
          {observedMessageCount > 0
            ? "Report volume has been observed."
            : observedMessageCount === 0
              ? "No report volume has been observed."
              : "Report volume is not known."}
        </p>
      </aside>
    );
  }
  const record = requiredRecords.find((candidate) => candidate.kind === "external-authorization");
  const actionNeeded = authorization.status === "missing" || authorization.status === "mismatch";
  const heading =
    authorization.status === "missing"
      ? "External report authorisation is missing"
      : authorization.status === "mismatch"
        ? "External report authorisation does not match"
        : "External report authorisation could not be checked";
  const volume =
    observedMessageCount == null
      ? "Report volume is not known. DNS verification is independent of report receipt."
      : actionNeeded
        ? observedMessageCount === 0
          ? "No report volume has been observed. Check this record first; zero volume alone does not prove a failure."
          : "Report volume has been observed, but this record still needs attention."
        : observedMessageCount === 0
          ? "No report volume has been observed, but DNS could not be checked. Retry verification; zero volume does not prove this record is missing."
          : "DNS could not be checked. Retry verification before treating this record as missing; zero volume would not prove that conclusion.";
  return (
    <aside
      className={`border-s-2 p-4 ${actionNeeded ? "border-fail bg-surface" : "border-warn bg-surface"}`}
      role={actionNeeded ? "alert" : "status"}
      aria-labelledby="external-authorization-notice-heading"
    >
      <h3 id="external-authorization-notice-heading" className="font-medium">
        {heading}
      </h3>
      <p>
        Status: <strong>{externalAuthorizationCopy[authorization.status]}</strong>.
        {record ? (
          <>
            {" "}
            The required record is <code>{record.name}</code> with value <code>{record.value}</code>
            .
          </>
        ) : null}
      </p>
      <p>{volume}</p>
      <p>
        {actionNeeded
          ? dnsPublicationUnavailable
            ? "Automated DNS publication is unavailable in this deployment flavour. Publish this external authorisation TXT record manually in your reporting domain's DNS zone, then retry DNS verification."
            : "The platform manages this authorisation record. Retry DNS verification or contact the platform administrator; do not publish it yourself."
          : "Retry DNS verification before taking remediation action; an unverifiable lookup is not evidence that the record is missing."}
      </p>
    </aside>
  );
}
export function MtastsPreview({ state }) {
  if (state === null || state.status === "loading")
    return (
      <section
        className="border-t border-border pt-4"
        aria-labelledby="mtasts-preview-heading"
        aria-busy="true"
      >
        <h3 id="mtasts-preview-heading" className="font-medium">
          MTA-STS policy preview
        </h3>
        <p className="text-ink-muted">Loading the policy preview from live MX records…</p>
      </section>
    );
  if (state.status !== "ready" || !isMtastsPreview(state.preview))
    return (
      <section
        className="border-s-2 border-fail bg-surface p-4"
        aria-labelledby="mtasts-preview-heading"
      >
        <h3 id="mtasts-preview-heading" className="font-medium">
          MTA-STS policy preview
        </h3>
        <p role="alert">
          {state.status === "error" ? state.error : "The MTA-STS preview response was invalid."}
        </p>
      </section>
    );
  const preview = state.preview;
  return (
    <section
      className="grid min-w-0 gap-3 border-t border-border pt-4"
      aria-labelledby="mtasts-preview-heading"
    >
      <div>
        <h3 id="mtasts-preview-heading" className="font-medium">
          MTA-STS policy preview
        </h3>
        <p className="text-ink-muted">
          Review the policy generated from this domain&apos;s live MX records. This preview has no
          publication side effect.
        </p>
      </div>
      <span data-v2-status-word="preview">Preview only</span>
      <dl className="grid gap-2 sm:grid-cols-3">
        <div>
          <dt>Mode</dt>
          <dd>
            <code>{preview.mode}</code>
          </dd>
        </div>
        <div>
          <dt>MX records</dt>
          <dd>
            <ul>
              {preview.mx.map((record) => (
                <li key={record}>
                  <code>{record}</code>
                </li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>DNS record</dt>
          <dd>
            <code>{preview.dnsRecord}</code>
          </dd>
        </div>
      </dl>
      <h4 className="font-medium">Policy body</h4>
      <pre
        className="max-w-full overflow-x-auto"
        role="region"
        tabIndex={0}
        aria-label="Generated MTA-STS policy"
      >
        <code>{preview.body}</code>
      </pre>
    </section>
  );
}

export function MtastsInitialPreparation({
  state,
  applicability,
  busy,
  onPrepare = () => {},
  onConfirmPublished = (_id, _revision) => {},
  onRefresh = (_id, _revision, _maxAge) => {},
  onPromote = (_id, _revision) => {},
  onRevert = (_id, _revision) => {},
  onEnforceBeforeFirstPublication = (_id, _revision, _maxAge) => {},
  onEnforceWithoutReadableIncumbent = (_maxAge) => {},
  onSetEnforceMaxAge = (_id, _revision, _maxAge) => {},
}) {
  const capabilities = useInstanceCapabilities();
  const dnsPublicationUnavailable = isCapabilityUnavailable(capabilities, "dns_publication");
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [initialEnforceConfirmationOpen, setInitialEnforceConfirmationOpen] = useState(false);
  const [operationOpen, setOperationOpen] = useState(null);
  const [maxAgeInput, setMaxAgeInput] = useState("3600");
  const activePolicy = state?.initial?.policy;
  const requestedMaxAge = Number(maxAgeInput);
  const hasValidMaxAge =
    /^\d+$/u.test(maxAgeInput) &&
    Number.isSafeInteger(requestedMaxAge) &&
    requestedMaxAge >= 300 &&
    requestedMaxAge <= 31_557_600;
  useEffect(() => {
    if (activePolicy) setMaxAgeInput(String(activePolicy.maxAge === 86400 ? 3600 : 86400));
  }, [activePolicy?.id, activePolicy?.maxAge]);
  if (["no-mx", "null-mx"].includes(applicability))
    return (
      <section className="border-t border-border pt-4">
        <h3>MTA-STS does not apply</h3>
        <p>
          This domain has no receiving mail servers. Use null MX to declare that it does not receive
          mail, and review lockdown for an intentionally non-sending domain.
        </p>
      </section>
    );
  if (applicability === "unavailable")
    return (
      <section className="border-t border-border pt-4">
        <h3>MTA-STS applicability could not be checked</h3>
        <p>Verify DNS before preparing or changing a policy.</p>
      </section>
    );
  if (state === null || state.status === "loading")
    return (
      <section
        className="border-t border-border pt-4"
        aria-labelledby="mtasts-initial-heading"
        aria-busy="true"
      >
        <h3 id="mtasts-initial-heading" className="font-medium">
          Stored MTA-STS policy
        </h3>
        <p className="text-ink-muted">Loading the stored policy state…</p>
      </section>
    );
  if (state.status !== "ready" || !isMtastsInitialState(state.initial))
    return (
      <section
        className="border-s-2 border-fail bg-surface p-4"
        aria-labelledby="mtasts-initial-heading"
      >
        <h3 id="mtasts-initial-heading" className="font-medium">
          Stored MTA-STS policy
        </h3>
        <p role="alert">
          {state.status === "error" ? state.error : "The stored MTA-STS response was invalid."}
        </p>
      </section>
    );

  const initial = state.initial;
  if (initial.state === "inactive")
    return (
      <section
        className="grid gap-3 border-t border-border pt-4"
        aria-labelledby="mtasts-initial-heading"
      >
        <h3 id="mtasts-initial-heading" className="font-medium">
          Stored MTA-STS policy
        </h3>
        <p>This domain is inactive, so an initial policy cannot be prepared.</p>
      </section>
    );

  if (initial.state === "absent")
    return (
      <section
        className="grid gap-3 border-t border-border pt-4"
        aria-labelledby="mtasts-initial-heading"
      >
        <div>
          <h3 id="mtasts-initial-heading" className="font-medium">
            Prepare an MTA-STS testing policy
          </h3>
          <p className="text-ink-muted">
            The policy will use this domain&apos;s complete published MX set and a bounded testing
            cache lifetime.
          </p>
        </div>
        <p>
          Saving makes the testing policy body publicly available immediately wherever the existing
          MTA-STS hostname is routed. Pending DNS discovery is not a private draft, proof of HTTPS
          reachability, or proof of current DNS verification. This action does not write DNS.
        </p>
        {dnsPublicationUnavailable ? (
          <p className="text-ink-soft" data-capability-note="mta-sts-manual-dns">
            Automated DNS publication is unavailable in this deployment flavour. Preparing a policy
            serves <code>/.well-known/mta-sts.txt</code> on the public endpoint; publish the{" "}
            <code>_mta-sts</code> TXT record in your own DNS and route the MTA-STS hostname through
            your TLS proxy, then confirm DNS discovery here.
          </p>
        ) : null}
        <div className="grid gap-2 border-t border-border pt-3">
          <p>
            Enforce-first can make senders fail delivery when MX is wrong. Use this only when no
            incumbent policy is readable; a readable incumbent must use the parity path. This action
            does not write DNS.
          </p>
          <label htmlFor="mtasts-incumbentless-enforce-max-age">Enforce max_age in seconds</label>
          <input
            id="mtasts-incumbentless-enforce-max-age"
            className={controlClass}
            type="number"
            min="300"
            max="31557600"
            step="1"
            value={maxAgeInput}
            onChange={(event) => setMaxAgeInput(event.target.value)}
            disabled={busy}
          />
          <button
            className={actionClass}
            type="button"
            onClick={openFromTrigger(() => setInitialEnforceConfirmationOpen(true))}
            disabled={busy || !hasValidMaxAge}
          >
            Enforce without a readable incumbent
          </button>
        </div>
        <button
          className={actionClass}
          type="button"
          onClick={openFromTrigger(() => setConfirmationOpen(true))}
          disabled={busy}
        >
          Prepare testing policy
        </button>
        {confirmationOpen && (
          <AlertDialog
            busy={busy}
            onClose={() => setConfirmationOpen(false)}
            aria-labelledby="mtasts-initial-confirmation-heading"
            aria-describedby="mtasts-initial-consequence"
          >
            <h4 id="mtasts-initial-confirmation-heading" className="font-medium">
              Confirm testing policy preparation
            </h4>
            <p id="mtasts-initial-consequence">
              Saving makes the testing policy body publicly available immediately wherever the
              existing MTA-STS hostname is routed. Pending DNS discovery is not a private draft,
              proof of HTTPS reachability, or proof of current DNS verification. No DNS record is
              written by this action.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                className={actionClass}
                type="button"
                onClick={(event) => closeAlertDialog(event, () => setConfirmationOpen(false))}
                data-dialog-initial-focus
                disabled={busy}
              >
                Cancel
              </button>
              <button
                className={actionClass}
                type="button"
                onClick={() => {
                  setConfirmationOpen(false);
                  onPrepare();
                }}
                disabled={busy}
              >
                Confirm preparation
              </button>
            </div>
          </AlertDialog>
        )}
        {initialEnforceConfirmationOpen && (
          <AlertDialog
            busy={busy}
            onClose={() => setInitialEnforceConfirmationOpen(false)}
            aria-labelledby="mtasts-initial-enforce-confirmation-heading"
            aria-describedby="mtasts-initial-enforce-consequence"
          >
            <h4 id="mtasts-initial-enforce-confirmation-heading" className="font-medium">
              Confirm enforce without incumbent
            </h4>
            <p id="mtasts-initial-enforce-consequence">
              This creates and publicly serves an enforce policy with a max_age of {requestedMaxAge}{" "}
              seconds. It can make senders fail delivery when MX is wrong. No DNS record is written
              by this action.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                className={actionClass}
                type="button"
                onClick={(event) =>
                  closeAlertDialog(event, () => setInitialEnforceConfirmationOpen(false))
                }
                data-dialog-initial-focus
                disabled={busy}
              >
                Cancel
              </button>
              <button
                className={actionClass}
                type="button"
                onClick={() => {
                  setInitialEnforceConfirmationOpen(false);
                  onEnforceWithoutReadableIncumbent(requestedMaxAge);
                }}
                disabled={busy}
              >
                Confirm initial enforcement
              </button>
            </div>
          </AlertDialog>
        )}
      </section>
    );

  const { policy } = initial;
  if (policy === undefined) return null;
  const nextMaxAge = requestedMaxAge;
  const validMaxAge = hasValidMaxAge && nextMaxAge !== policy.maxAge;
  return (
    <section
      className="grid min-w-0 gap-3 border-t border-border pt-4"
      aria-labelledby="mtasts-initial-heading"
    >
      <div>
        <h3 id="mtasts-initial-heading" className="font-medium">
          Stored MTA-STS policy
        </h3>
        <p className="text-ink-muted">{recordsCopy.storedMtasts}</p>
      </div>
      <p data-v2-status-word="mtasts-discovery">
        {initial.discovery === "pending"
          ? "Pending DNS discovery. This does not verify DNS or HTTPS reachability."
          : "DNS discovery is recorded. This does not prove HTTPS reachability."}
      </p>
      <dl className="grid gap-2 sm:grid-cols-3">
        <div>
          <dt>Policy id</dt>
          <dd>
            <code>{policy.id}</code>
          </dd>
        </div>
        <div>
          <dt>Mode</dt>
          <dd>
            <code>{policy.mode}</code>
          </dd>
        </div>
        <div>
          <dt>max_age</dt>
          <dd>{policy.maxAge} seconds</dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>{formatOperatorTimestamp(policy.createdAt)}</dd>
        </div>
        <div>
          <dt>Published</dt>
          <dd>
            {policy.publishedAt === null
              ? "Not marked published"
              : formatOperatorTimestamp(policy.publishedAt)}
          </dd>
        </div>
        <div>
          <dt>MX records</dt>
          <dd>
            <ul>
              {policy.mx.map((record) => (
                <li key={record}>
                  <code>{record}</code>
                </li>
              ))}
            </ul>
          </dd>
        </div>
      </dl>
      <h4 className="font-medium">Stored policy body</h4>
      <pre
        className="max-w-full overflow-x-auto"
        role="region"
        tabIndex={0}
        aria-label="Stored MTA-STS policy"
      >
        <code>{policy.body}</code>
      </pre>
      {initial.discovery === "pending" ? (
        <div className="grid gap-2 border-t border-border pt-3">
          <p>
            Confirm DNS discovery only after the served policy body and the published discovery TXT
            both carry this policy id. The server checks DNS before marking it published. This
            action does not write DNS.
          </p>
          <button
            className={actionClass}
            type="button"
            disabled={busy}
            onClick={openFromTrigger(() => setOperationOpen("confirm"))}
          >
            Confirm DNS discovery
          </button>
          {policy.mode === "testing" && (
            <>
              <label htmlFor="mtasts-prepublication-max-age">Enforce max_age in seconds</label>
              <input
                id="mtasts-prepublication-max-age"
                className={controlClass}
                type="number"
                min="300"
                max="31557600"
                step="1"
                value={maxAgeInput}
                onChange={(event) => setMaxAgeInput(event.target.value)}
                disabled={busy}
              />
              <button
                className={actionClass}
                type="button"
                disabled={busy || !validMaxAge}
                onClick={openFromTrigger(() => setOperationOpen("prepublication-enforce"))}
              >
                Enforce before first publication
              </button>
            </>
          )}
        </div>
      ) : initial.discovery === "published" &&
        (policy.mode === "testing" || policy.mode === "enforce") ? (
        <div className="grid gap-2 border-t border-border pt-3">
          {policy.mode === "testing" ? (
            <>
              <p>
                Refreshing changes the publicly served testing body first and returns discovery to
                pending. Update the discovery TXT to the new id only after reading back the served
                body. This action does not write DNS.
              </p>
              <label htmlFor="mtasts-refresh-max-age">New max_age in seconds</label>
              <input
                id="mtasts-refresh-max-age"
                className={controlClass}
                type="number"
                min="300"
                max="31557600"
                step="1"
                value={maxAgeInput}
                onChange={(event) => setMaxAgeInput(event.target.value)}
                disabled={busy}
              />
              <button
                className={actionClass}
                type="button"
                disabled={busy || !validMaxAge}
                onClick={openFromTrigger(() => setOperationOpen("refresh"))}
              >
                Refresh testing policy
              </button>
              <button
                className={actionClass}
                type="button"
                disabled={busy}
                id={MTASTS_PROMOTION_CONTROL_ID}
                ref={focusLinkedMtastsPromotion}
                onClick={openFromTrigger(() => setOperationOpen("promote"))}
              >
                Promote to enforce
              </button>
            </>
          ) : (
            <>
              <label htmlFor="mtasts-enforce-max-age">New max_age in seconds</label>
              <input
                id="mtasts-enforce-max-age"
                className={controlClass}
                type="number"
                min="300"
                max="31557600"
                step="1"
                value={maxAgeInput}
                onChange={(event) => setMaxAgeInput(event.target.value)}
                disabled={busy}
              />
              <button
                className={actionClass}
                type="button"
                disabled={busy || !validMaxAge}
                onClick={openFromTrigger(() => setOperationOpen("set-enforce-max-age"))}
              >
                Set enforce max_age
              </button>
              <p>
                Rolling back replaces this enforce body with a server-derived testing body at the
                same max_age and returns discovery to pending. Read the new body before changing
                DNS. This action does not write DNS.
              </p>
              <button
                className={actionClass}
                type="button"
                disabled={busy}
                onClick={openFromTrigger(() => setOperationOpen("revert"))}
              >
                Revert to testing
              </button>
            </>
          )}
        </div>
      ) : null}
      {operationOpen !== null && (
        <AlertDialog
          busy={busy}
          onClose={() => setOperationOpen(null)}
          aria-labelledby="mtasts-operation-heading"
          aria-describedby="mtasts-operation-consequence"
        >
          <h4 id="mtasts-operation-heading" className="font-medium">
            {operationOpen === "confirm"
              ? "Confirm published discovery"
              : operationOpen === "refresh"
                ? "Confirm testing refresh"
                : operationOpen === "promote"
                  ? "Confirm promotion"
                  : operationOpen === "prepublication-enforce"
                    ? "Confirm pre-publication enforcement"
                    : operationOpen === "set-enforce-max-age"
                      ? "Confirm enforce max_age change"
                      : "Confirm rollback"}
          </h4>
          <p id="mtasts-operation-consequence">
            {operationOpen === "confirm"
              ? "The server will check the discovery TXT against this stored policy id before marking it published. No DNS record is written."
              : operationOpen === "refresh"
                ? `The served body will change to max_age ${nextMaxAge} before any discovery TXT change. The new id must be read back before updating DNS. No DNS record is written.`
                : operationOpen === "promote"
                  ? "The server will derive the current MX set and store an enforce body at this max_age. The new id must be read back before updating DNS. No DNS record is written."
                  : operationOpen === "prepublication-enforce"
                    ? `The server will require a matching incumbent enforce policy before storing an enforce body at max_age ${nextMaxAge}. The new id must be read back before any DNS change. No DNS record is written.`
                    : operationOpen === "set-enforce-max-age"
                      ? `The served enforce body will change to max_age ${nextMaxAge} before any discovery TXT change. The new id must be read back before updating DNS. No DNS record is written.`
                      : "The server will derive the current MX set and store a testing body at this max_age. The new id must be read back before updating DNS. No DNS record is written."}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              className={actionClass}
              type="button"
              disabled={busy}
              onClick={(event) => closeAlertDialog(event, () => setOperationOpen(null))}
              data-dialog-initial-focus
            >
              Cancel
            </button>
            <button
              className={actionClass}
              type="button"
              disabled={
                busy ||
                ((operationOpen === "refresh" ||
                  operationOpen === "prepublication-enforce" ||
                  operationOpen === "set-enforce-max-age") &&
                  !validMaxAge)
              }
              onClick={() => {
                const operation = operationOpen;
                setOperationOpen(null);
                if (operation === "confirm") onConfirmPublished(policy.id, policy.revision);
                else if (operation === "refresh") onRefresh(policy.id, policy.revision, nextMaxAge);
                else if (operation === "promote") onPromote(policy.id, policy.revision);
                else if (operation === "prepublication-enforce")
                  onEnforceBeforeFirstPublication(policy.id, policy.revision, nextMaxAge);
                else if (operation === "set-enforce-max-age")
                  onSetEnforceMaxAge(policy.id, policy.revision, nextMaxAge);
                else onRevert(policy.id, policy.revision);
              }}
            >
              {operationOpen === "confirm"
                ? "Confirm discovery"
                : operationOpen === "refresh"
                  ? "Confirm refresh"
                  : operationOpen === "promote"
                    ? "Confirm promotion"
                    : operationOpen === "prepublication-enforce"
                      ? "Confirm enforcement"
                      : operationOpen === "set-enforce-max-age"
                        ? "Confirm max_age change"
                        : "Confirm rollback"}
            </button>
          </div>
        </AlertDialog>
      )}
    </section>
  );
}

export function DomainDetailLoadState({ error = "", onRetry = () => {} }) {
  return error ? (
    <section className="border-s-2 border-fail bg-surface p-4" role="alert">
      <h2 className="font-medium">The monitored domain could not load</h2>
      <p>{error}</p>
      <div className="mt-3 flex gap-2">
        <button className={actionClass} type="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    </section>
  ) : (
    <p className="text-ink-muted" role="status">
      Loading domain…
    </p>
  );
}
export function DomainRecommendation({ recommendation, intentionallyNonSending }) {
  if (recommendation == null) return null;
  const sendingGuidance = intentionallyNonSending === false && !recommendation.complete;
  const seen = new Set();
  const unique = (value) => {
    const text =
      typeof value === "string"
        ? recommendationDisplayText(value.replace(/\s+/gu, " ").trim())
        : "";
    if (!text || seen.has(text)) return null;
    seen.add(text);
    return text;
  };
  const groupReason = sendingGuidance ? null : unique(recommendation.group.reason);
  const evidence =
    recommendation.evidenceAvailability === "retention-expired"
      ? "Retention expired for this window"
      : recommendation.evidenceAvailability === "never-received"
        ? "No reports received for this window"
        : null;
  return (
    <section
      className="grid gap-3 border-t border-border pt-4"
      aria-labelledby="domain-recommendation-heading"
    >
      <h3 id="domain-recommendation-heading" className="font-medium">
        Policy recommendation
      </h3>
      {sendingGuidance ? (
        <div className="grid justify-items-start gap-2">
          <h4 className="font-semibold">Sending-domain policy guidance</h4>
          <p>
            Review your sending sources and DMARC rollout readiness before changing DNS. The saved
            sending intent is not enough to recommend exact records.
          </p>
          <a
            className="font-medium underline decoration-border hover:decoration-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            href="/rollout"
          >
            Review rollout readiness
          </a>
        </div>
      ) : (
        <>
          <h4>{recommendation.group.title}</h4>
          {groupReason && <p>{groupReason}</p>}
        </>
      )}
      {evidence && <p data-v2-status-word="evidence">{evidence}</p>}
      <p data-v2-status-word="recommendation">
        {recommendation.complete
          ? "The evidence needed for this recommendation is complete."
          : "Recommendation evidence is incomplete. Review the unavailable evidence before publishing anything."}
      </p>
      <ul className="grid gap-3">
        {recommendation.group.records.map((record) => {
          const reason = unique(record.reason);
          const risk = unique(record.risk.detail);
          return (
            <li className="border-t border-border pt-3" key={record.id}>
              <strong>
                {record.type} {record.name}
              </strong>
              {reason && <p>{reason}</p>}
              {risk && <p className="text-ink-muted">{risk}</p>}
              {record.recommendedValue && (
                <>
                  <code>{record.recommendedValue}</code>
                  {recommendation.complete && (
                    <CopyButton value={record.recommendedValue} name={record.name} />
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
export function DomainChangePreviewPanel({
  preview,
  modeChanged,
  busy,
  canApply,
  onAcknowledge,
  onApply,
  confirmationOpen = false,
  onOpenConfirmation = () => {},
  onCancelConfirmation = () => {},
}) {
  return (
    <section
      className="grid gap-3 border-t border-border pt-4"
      aria-labelledby="domain-change-preview-heading"
    >
      <h4 id="domain-change-preview-heading" className="font-medium">
        Review before applying
      </h4>
      <p>{preview.consequence}</p>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div>
          <dt>Current ingest mode</dt>
          <dd>{modeDetails[preview.currentIngestMode]?.name}</dd>
        </div>
        <div>
          <dt>Requested ingest mode</dt>
          <dd>{modeDetails[preview.requestedIngestMode]?.name}</dd>
        </div>
        <div>
          <dt>Current active state</dt>
          <dd>{preview.currentIsActive ? "Active" : "Inactive"}</dd>
        </div>
        <div>
          <dt>Requested active state</dt>
          <dd>{preview.requestedIsActive ? "Active" : "Inactive"}</dd>
        </div>
        <div>
          <dt>Current report address</dt>
          <dd>
            <code>{preview.currentReportAddress}</code>
          </dd>
        </div>
        <div>
          <dt>Resulting report address</dt>
          <dd>
            <code>{preview.resultingReportAddress}</code>
          </dd>
        </div>
        <div>
          <dt>Address effect</dt>
          <dd>
            {preview.effect === "report-address-changed"
              ? "Report address changes"
              : "Report address unchanged"}
          </dd>
        </div>
        <div>
          <dt>Report token</dt>
          <dd>Preserved</dd>
        </div>
      </dl>
      <h5 className="font-medium">Required DNS record changes</h5>
      {preview.requiredRecordChanges.length === 0 ? (
        <p className="text-ink-muted">No DNS record changes are required.</p>
      ) : (
        <ol className="grid gap-3">
          {preview.requiredRecordChanges.map((change) => (
            <li
              className="border-t border-border pt-3"
              key={`${change.action}-${change.record.name}`}
            >
              <strong>{change.action}</strong> <code>{change.record.name}</code>
              <p>
                <code>{change.record.value}</code>
              </p>
              <p className="text-ink-muted">{change.record.rationale}</p>
              {change.previousValue === null ? null : (
                <p>
                  Previous value: <code>{change.previousValue}</code>
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
      {modeChanged && (
        <button
          className={actionClass}
          type="button"
          onClick={openFromTrigger(onOpenConfirmation)}
          disabled={busy}
        >
          Review address change
        </button>
      )}
      <button className={actionClass} type="button" onClick={onApply} disabled={busy || !canApply}>
        Apply changes
      </button>
      {confirmationOpen && (
        <AlertDialog
          busy={busy}
          onClose={onCancelConfirmation}
          aria-labelledby="domain-change-confirmation-heading"
          aria-describedby="domain-change-consequence"
        >
          <h5 id="domain-change-confirmation-heading" className="font-medium">
            Confirm address change
          </h5>
          <p id="domain-change-consequence">
            Changing ingest mode changes the report address and requires the DNS changes shown
            above.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              className={actionClass}
              type="button"
              onClick={(event) => closeAlertDialog(event, onCancelConfirmation)}
              data-dialog-initial-focus
              disabled={busy}
            >
              Cancel
            </button>
            <button
              className={actionClass}
              type="button"
              onClick={() => onAcknowledge(true)}
              disabled={busy}
            >
              Confirm address change
            </button>
          </div>
        </AlertDialog>
      )}
    </section>
  );
}
function DnsRecordTable({ records, verification }) {
  const byName = new Map((verification?.records ?? []).map((record) => [record.name, record]));
  if (records.length === 0) return <p>No DNS records are required for this domain.</p>;
  return (
    <div
      className="min-w-0 overflow-x-auto rounded-md border border-border bg-surface"
      role="region"
      aria-label="DNS record comparison, scrollable"
      tabIndex={0}
    >
      <table className="w-full min-w-[42rem] table-fixed">
        <caption>Required DNS records</caption>
        <thead>
          <tr>
            <th className="w-1/3" scope="col">
              Record
            </th>
            <th className="w-1/3" scope="col">
              Observed
            </th>
            <th className="w-1/3" scope="col">
              Expected
            </th>
          </tr>
        </thead>
        <tbody>
          {records.map((record) => {
            const result = byName.get(record.name);
            const observed = [...new Set(result?.observed ?? [])];
            const expected = copyValueForRecord(record, result);
            return (
              <tr key={record.name}>
                <th className="min-w-0" scope="row">
                  <div className="grid min-w-0 justify-items-start gap-2 font-normal">
                    <code className="min-w-0 break-all font-medium">{record.name}</code>
                    <CopyButton
                      key={`host:${record.name}`}
                      value={record.name}
                      name={`${record.name} (host name)`}
                    />
                    <span>
                      {record.type} ·{" "}
                      {record.publishedBy === "platform" ? "Platform-managed" : "Customer-managed"}
                    </span>
                    <span data-v2-status-word="record" className="font-semibold">
                      {statusCopy[result?.status] ?? "Not yet checked"}
                    </span>
                    <span className="min-w-0 break-words text-ink-muted">
                      {result?.detail ?? record.rationale}
                    </span>
                  </div>
                </th>
                <td className="min-w-0">
                  {observed.length > 0 ? (
                    <ul className="grid min-w-0 gap-3">
                      {observed.map((value, index) => (
                        <li className="grid min-w-0 justify-items-start gap-2" key={value}>
                          <code className="min-w-0 max-w-full break-all">
                            {value === "" ? '"" (empty TXT value)' : value}
                          </code>
                          <CopyButton
                            value={value}
                            name={`${record.name} (observed ${index + 1})`}
                          />
                        </li>
                      ))}
                    </ul>
                  ) : result?.status === "unverifiable" ? (
                    "Lookup unavailable"
                  ) : result ? (
                    "No TXT value found"
                  ) : (
                    "Not yet checked"
                  )}
                </td>
                <td
                  className={
                    result?.status === "mismatch" ? "min-w-0 border-s-2 border-warn" : "min-w-0"
                  }
                >
                  {expected !== null ? (
                    <div className="grid min-w-0 justify-items-start gap-2">
                      <code className="min-w-0 max-w-full break-all">{expected}</code>
                      <CopyButton
                        key={expected}
                        value={expected}
                        name={`${record.name} (expected)`}
                      />
                    </div>
                  ) : result?.status === "published" ? (
                    "Already published. No change needed."
                  ) : result?.status === "mismatch" ? (
                    "Correct or consolidate the published DMARC record before copying a merged value."
                  ) : (
                    "Verify DNS before preparing a value to publish."
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ProviderDnsOutcome({ providerPublication, verification }) {
  if (providerPublication === null || providerPublication === undefined) return null;
  if (providerPublication.status === "error") {
    return (
      <div
        className="grid gap-1 border-s-2 border-fail bg-raised p-3"
        data-provider-dns-outcome="error"
        role="alert"
      >
        <strong>Publication failed</strong>
        <p>{providerPublication.error}</p>
        <p className="text-ink-muted">
          Use the Required DNS records table below to publish the DNS records manually.
        </p>
      </div>
    );
  }
  const publication = providerPublication.publication;
  if (!publication) return null;
  if (publication.status === "confirmed") {
    const verified = verification?.status === "verified";
    return (
      <div
        className="grid gap-1 border-s-2 border-primary bg-raised p-3"
        data-provider-dns-outcome="confirmed"
      >
        <strong>Confirmed</strong>
        <p>
          {publication.published.length > 0
            ? `Published ${publication.published.map((record) => record.name).join(", ")} in zone ${publication.zone.name} and confirmed through DNS read-back.`
            : `Required customer records were already present in zone ${publication.zone.name} and confirmed through DNS read-back.`}
        </p>
        <p className="text-ink-muted">
          {verified
            ? "Independent DNS verification also confirms this domain is verified."
            : "Independent DNS verification still decides the result. Review the Required DNS records table below or run Verify DNS now."}
        </p>
      </div>
    );
  }
  if (publication.status === "unconfirmed") {
    const pendingNames = publication.pending.map((record) => record.name).join(", ");
    return (
      <div
        className="grid gap-1 border-s-2 border-warn bg-raised p-3"
        data-provider-dns-outcome="unconfirmed"
      >
        <strong>Unconfirmed</strong>
        <p>
          Targeted zone {publication.zone.name}, but independent DNS read-back has not confirmed{" "}
          {pendingNames || "the required records"} yet.
        </p>
        <p className="text-ink-muted">
          Wait for DNS propagation and run Verify DNS now, or publish the records manually using the
          Required DNS records table below.
        </p>
      </div>
    );
  }
  if (publication.status === "zone-not-in-scope") {
    return (
      <div
        className="grid gap-1 border-s-2 border-warn bg-raised p-3"
        data-provider-dns-outcome="out-of-scope"
      >
        <strong>Out of scope</strong>
        <p>
          No zone accessible to the server&apos;s DNS provider token covers{" "}
          <code>{publication.domain}</code>. No DNS record was written.
        </p>
        <p className="text-ink-muted">
          Publish the records manually using the Required DNS records table below.
        </p>
      </div>
    );
  }
  if (publication.status === "raw-records") {
    return (
      <div
        className="grid gap-1 border-s-2 border-warn bg-raised p-3"
        data-provider-dns-outcome="manual-fallback"
      >
        <strong>Manual fallback</strong>
        <p>
          The server-configured DNS provider was unavailable, so no DNS record was written
          automatically.
        </p>
        <p className="text-ink-muted">
          Publish the records manually using the Required DNS records table below.
        </p>
      </div>
    );
  }
  return null;
}

function ProviderDnsPublication({
  detail,
  verification,
  busy,
  publishingProviderDns,
  providerPublication,
  onPublishProviderDns,
}) {
  if (detail.providerDnsConfigured !== true && !providerPublication) return null;
  const label = publishingProviderDns ? "Publishing via DNS provider…" : "Publish via DNS provider";
  return (
    <section
      className="grid min-w-0 justify-items-start gap-2 rounded-md border border-border bg-surface p-4"
      aria-labelledby="provider-dns-heading"
      data-provider-dns="configured"
    >
      <h3 id="provider-dns-heading" className="font-medium">
        Provider DNS publication
      </h3>
      <p className="text-ink-muted">
        Optional: publish customer-owned TXT records through the server-configured DNS provider.
        Credentials stay on the server, and independent DNS verification still decides the result.
      </p>
      <button
        className={actionClass}
        type="button"
        onClick={onPublishProviderDns}
        disabled={busy || !detail.isActive}
        aria-busy={publishingProviderDns}
      >
        {label}
      </button>
      {!detail.isActive && (
        <p className="text-ink-muted">
          Activate this domain before publishing through the DNS provider, or use the Required DNS
          records table below manually.
        </p>
      )}
      <ProviderDnsOutcome providerPublication={providerPublication} verification={verification} />
    </section>
  );
}

export function DomainDetail({
  detail,
  verification,
  busy,
  verifying = false,
  publishingProviderDns = false,
  providerPublication = null,
  onVerify,
  onPublishProviderDns = () => {},
  onRemove,
  editDraft,
  onEditChange,
  onPreviewChange,
  onApplyChange,
  sendingIntentEvidence,
  onReviewSendingIntent,
  mtastsPreview,
  mtastsInitial = null,
  onPrepareMtasts = () => {},
  onConfirmMtastsPublished = (_id, _revision) => {},
  onRefreshMtasts = (_id, _revision, _maxAge) => {},
  onPromoteMtasts = (_id, _revision) => {},
  onRevertMtasts = (_id, _revision) => {},
  onEnforceMtastsBeforeFirstPublication = (_id, _revision, _maxAge) => {},
  onEnforceMtastsWithoutReadableIncumbent = (_maxAge) => {},
  onSetMtastsEnforceMaxAge = (_id, _revision, _maxAge) => {},
  onAcknowledge,
  changeConfirmationOpen = false,
  onOpenChangeConfirmation = () => {},
  onCancelChangeConfirmation = () => {},
  removeConfirmationOpen = false,
  onOpenRemoveConfirmation = () => {},
  onCancelRemoveConfirmation = () => {},
}) {
  const verifyLabel = verifying ? "Checking DNS…" : "Verify DNS now";
  const hasChanges = hasDomainChanges(detail, editDraft);
  const modeChanged = editDraft.ingestMode !== detail.ingestMode;
  const intentSelect = useRef(null);
  const intentOnlyPreview =
    editDraft.preview != null &&
    !modeChanged &&
    editDraft.isActive === detail.isActive &&
    editDraft.intentionallyNonSending !== detail.intentionallyNonSending;
  const canApply = canApplyDomainChange(
    detail,
    editDraft,
    editDraft.preview,
    editDraft.acknowledged,
  );
  const { observedRecord: observedDmarcRecord, multipleObserved: multipleObservedDmarc } =
    extractObservedDmarcRecord(verification, detail.domain);
  return (
    <>
      <section
        data-v2-detail="domains"
        className="grid min-w-0 gap-6 text-sm text-ink"
        aria-labelledby="records-heading"
      >
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="records-heading" className="break-words text-base font-semibold">
              DNS records for {detail.domain}
            </h2>
            <p>
              Reports are sent to <code className="break-all">{detail.reportAddress}</code>.{" "}
              <CopyButton name="report address" value={detail.reportAddress} />
            </p>
            <details id="domain-records-help">
              <summary>What these records do</summary>
              <p className="text-ink-muted">
                These records tell receivers where to send this domain&apos;s reports. Published
                means the latest DNS check found the required reporting record. A record that could
                not be checked is unknown, not missing.
              </p>
            </details>
          </div>
          <Button
            type="button"
            aria-label={`${verifyLabel} for ${detail.domain}`}
            onClick={onVerify}
            disabled={busy}
            aria-busy={verifying}
          >
            <ArrowsClockwiseIcon aria-hidden="true" size={14} />
            {verifyLabel}
          </Button>
        </header>
        <div className="grid min-w-0 gap-2">
          {verification && (
            <p data-domain-verification={verification.status} role="status">
              {verificationCopy[verification.status]} · checked{" "}
              {formatOperatorTimestamp(verification.checkedAt)}
            </p>
          )}
          {detail.requiredRecords.length > 0 && (
            <p className="text-xs text-ink-muted md:hidden">
              Scroll the table to compare both values.
            </p>
          )}
          <ProviderDnsPublication
            detail={detail}
            verification={verification}
            busy={busy}
            publishingProviderDns={publishingProviderDns}
            providerPublication={providerPublication}
            onPublishProviderDns={onPublishProviderDns}
          />
          <DnsRecordTable records={detail.requiredRecords} verification={verification} />
        </div>
        <ExternalAuthorizationNotice
          health={detail.health ?? null}
          requiredRecords={detail.requiredRecords}
          observedMessageCount={
            detail.recommendation?.observedMessageCount ?? detail.observedMessageCount
          }
          publication={detail.authorizationPublication}
        />
        <DmarcRecordEditor
          domain={detail.domain}
          observedRecord={observedDmarcRecord}
          multipleObserved={multipleObservedDmarc}
          suggestedReportAddress={detail.reportAddress}
          headingLevel="h3"
          className="grid min-w-0 gap-4 border-t border-border pt-4"
        />
        <section
          className="grid gap-3 border-t border-border pt-4"
          aria-labelledby="domain-editor-heading"
        >
          <h3 id="domain-editor-heading" className="font-medium">
            Edit monitored domain
          </h3>
          <p className="text-ink-muted">
            Change how reports are routed or pause attribution without removing the domain and its
            history.
          </p>
          <label htmlFor="edit-ingest-mode">Ingest mode</label>
          <select
            className={controlClass}
            id="edit-ingest-mode"
            value={editDraft.ingestMode}
            onChange={(event) => onEditChange("ingestMode", event.target.value)}
            disabled={busy}
          >
            {Object.entries(modeDetails).map(([value, option]) => (
              <option value={value} key={value}>
                {option.name}
              </option>
            ))}
          </select>
          <label className="flex gap-2">
            <input
              className="min-h-0"
              type="checkbox"
              checked={editDraft.isActive}
              onChange={(event) => onEditChange("isActive", event.target.checked)}
              disabled={busy}
            />
            <span>
              Active. Deactivation stops attribution here but does not change DNS or withdraw the
              published report address.
            </span>
          </label>
          {!hasChanges && !editDraft.preview && (
            <SendingIntentSuggestion
              detail={detail}
              evidence={sendingIntentEvidence}
              busy={busy}
              onReview={onReviewSendingIntent}
            />
          )}
          <label htmlFor="edit-sending-intent">Sending intent</label>
          <select
            className={controlClass}
            ref={intentSelect}
            id="edit-sending-intent"
            value={
              editDraft.intentionallyNonSending == null
                ? "unknown"
                : editDraft.intentionallyNonSending
                  ? "non-sending"
                  : "sending"
            }
            onChange={(event) =>
              onEditChange(
                "intentionallyNonSending",
                event.target.value === "unknown" ? null : event.target.value === "non-sending",
              )
            }
            disabled={busy}
          >
            <option value="unknown">Intent unknown</option>
            <option value="sending">Intended to send mail</option>
            <option value="non-sending">Intentionally non-sending</option>
          </select>
          <p className="text-ink-muted">
            This is an operator assertion. Unknown never means that the domain sends mail.
          </p>
          {!intentOnlyPreview && (
            <button
              className={actionClass}
              type="button"
              onClick={onPreviewChange}
              disabled={busy || !hasChanges}
            >
              Preview changes
            </button>
          )}
          {intentOnlyPreview ? (
            <SendingIntentConfirmation
              preview={editDraft.preview}
              busy={busy}
              canApply={canApply}
              onApply={onApplyChange}
              onCancel={() => {
                onEditChange("intentionallyNonSending", detail.intentionallyNonSending);
                intentSelect.current?.focus();
              }}
            />
          ) : (
            editDraft.preview && (
              <DomainChangePreviewPanel
                preview={editDraft.preview}
                modeChanged={modeChanged}
                busy={busy}
                canApply={canApply}
                onAcknowledge={onAcknowledge}
                onApply={onApplyChange}
                confirmationOpen={changeConfirmationOpen}
                onOpenConfirmation={onOpenChangeConfirmation}
                onCancelConfirmation={onCancelChangeConfirmation}
              />
            )
          )}
        </section>
        <DomainRecommendation
          recommendation={detail.recommendation}
          intentionallyNonSending={detail.intentionallyNonSending}
        />
        {!["no-mx", "null-mx"].includes(mtastsInitial?.applicability) && (
          <MtastsPreview key={detail.domain} state={mtastsPreview} />
        )}
        <MtastsInitialPreparation
          key={`${detail.domain}-initial`}
          state={mtastsInitial}
          applicability={mtastsInitial?.applicability ?? "unavailable"}
          busy={busy}
          onPrepare={onPrepareMtasts}
          onConfirmPublished={onConfirmMtastsPublished}
          onRefresh={onRefreshMtasts}
          onPromote={onPromoteMtasts}
          onRevert={onRevertMtasts}
          onEnforceBeforeFirstPublication={onEnforceMtastsBeforeFirstPublication}
          onEnforceWithoutReadableIncumbent={onEnforceMtastsWithoutReadableIncumbent}
          onSetEnforceMaxAge={onSetMtastsEnforceMaxAge}
        />
        <section
          className="grid justify-items-start gap-3 rounded-md border border-fail bg-surface p-4"
          aria-labelledby="domain-danger-heading"
        >
          <h3 id="domain-danger-heading" className="font-semibold text-fail">
            Remove monitored domain
          </h3>
          <p className="text-ink-muted">{detail.removal.summary}</p>
          <Button
            intent="destructive"
            type="button"
            onClick={openFromTrigger(onOpenRemoveConfirmation)}
            disabled={busy}
          >
            <TrashIcon aria-hidden="true" size={14} />
            Remove domain
          </Button>
        </section>
      </section>
      {removeConfirmationOpen && (
        <AlertDialog
          busy={busy}
          onClose={onCancelRemoveConfirmation}
          aria-labelledby="domain-remove-heading"
          aria-describedby="domain-remove-consequence"
        >
          <h3 id="domain-remove-heading" className="font-medium">
            Remove monitored domain
          </h3>
          <p id="domain-remove-consequence">{detail.removal.summary}</p>
          <p className="text-ink-muted">
            Removing this domain stops new attribution. It does not change published DNS records.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              className={actionClass}
              type="button"
              onClick={(event) => closeAlertDialog(event, onCancelRemoveConfirmation)}
              data-dialog-initial-focus
              disabled={busy}
            >
              Cancel
            </button>
            <Button intent="destructive" type="button" onClick={onRemove} disabled={busy}>
              Remove domain
            </Button>
          </div>
        </AlertDialog>
      )}
    </>
  );
}
