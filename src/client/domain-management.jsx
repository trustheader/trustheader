import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { clearRememberedPolicyDomain } from "./app-shell.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import {
  DomainChangePreviewPanel,
  DomainDetail,
  DomainDetailLoadState,
  DomainRecommendation,
  ExternalAuthorizationNotice,
  MtastsInitialPreparation,
  MtastsPreview,
} from "./domain-management/detail.jsx";
import { refreshEnrollmentAuthorization } from "./domain-management/enrollment.js";
import {
  DomainAddForm,
  domainInputWithoutUrl,
  IngestModeDisclosure,
} from "./domain-management/editor.jsx";
import { DomainHeader } from "./domain-management/header.jsx";
import { DomainHealthChip, DomainHealthIndicator, DomainList } from "./domain-management/list.jsx";
import {
  buildDomainMutationBody,
  canApplyDomainChange,
  copyValueForRecord,
  domainHealthState,
  hasDomainChanges,
  isMtastsInitialState,
  isMtastsPreview,
  needsManualVerification,
} from "./domain-management/model.js";
import {
  apiRequest,
  checkDomainDns,
  createDomain,
  deleteDomain,
  fetchDomain,
  fetchDomains,
  fetchDomainSetupJourney,
  fetchMtastsPolicy,
  fetchMtastsPreview,
  patchDomain,
  scheduleDomainRead,
  updateMtastsPolicy,
} from "./domain-management/requests.js";
import { useFormValidation } from "./form-validation.jsx";
import { safeDecode } from "./surface-shared.jsx";

export { delegationExitHref } from "./domain-management/header.jsx";
export {
  buildDomainMutationBody,
  canApplyDomainChange,
  copyValueForRecord,
  DomainAddForm,
  DomainChangePreviewPanel,
  DomainDetail,
  DomainDetailLoadState,
  DomainHealthChip,
  DomainHealthIndicator,
  DomainList,
  DomainRecommendation,
  domainHealthState,
  ExternalAuthorizationNotice,
  hasDomainChanges,
  IngestModeDisclosure,
  isMtastsInitialState,
  MtastsInitialPreparation,
  MtastsPreview,
  needsManualVerification,
};
export const domainSurfaceHref = (surface, domain) =>
  `/${surface}?policyDomain=${encodeURIComponent(domain)}`;
export function domainManagementView(pathname) {
  if (pathname === "/domains/new") return { kind: "add", domain: null };
  if (pathname.startsWith("/domains/")) {
    const encoded = pathname.slice("/domains/".length).split("/")[0];
    const decoded = encoded === "" ? "" : safeDecode(encoded);
    return decoded === "" ? { kind: "list", domain: null } : { kind: "detail", domain: decoded };
  }
  return { kind: "list", domain: null };
}
const navigateTo = (path) => globalThis.location?.assign?.(path);
const headerActionClass =
  "min-h-0 border border-border bg-raised px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
export async function loadDomainList(request = defaultFetch) {
  const data = await fetchDomains(request);
  if (!Array.isArray(data?.domains)) throw new Error("The monitored domains response was invalid.");
  return data.domains;
}
export async function loadDomainDetail(domain, request = defaultFetch, signal) {
  const data = await fetchDomain(domain, signal, request);
  if (
    data?.domain === null ||
    typeof data?.domain !== "object" ||
    Array.isArray(data.domain) ||
    data.domain.domain !== domain
  )
    throw new Error("The monitored domain response was invalid.");
  return data.domain;
}
const errorMessage = (cause, fallback) => (cause instanceof Error ? cause.message : fallback);
export async function loadMtastsInitialState(domain, request = defaultFetch) {
  try {
    const data = await fetchMtastsPolicy(domain, request);
    if (!isMtastsInitialState(data)) {
      throw new Error("The stored MTA-STS response was invalid.");
    }
    return { status: "ready", domain, initial: data, error: "" };
  } catch (cause) {
    return {
      status: "error",
      domain,
      initial: null,
      error: errorMessage(cause, "The stored MTA-STS policy could not load."),
    };
  }
}
export async function confirmMtastsPublished(
  domain,
  expectedPolicyId,
  expectedRevision,
  request = defaultFetch,
) {
  const data = await updateMtastsPolicy(
    domain,
    { confirmation: "confirm-testing-policy", expectedPolicyId, expectedRevision },
    request,
  );
  if (
    !isMtastsInitialState(data) ||
    data.state !== "prepared" ||
    data.domain !== domain ||
    data.discovery !== "published" ||
    data.policy.id !== expectedPolicyId ||
    typeof data.confirmed !== "boolean"
  )
    throw new Error("The stored MTA-STS response was invalid.");
  return data;
}
export async function refreshMtastsTesting(
  domain,
  expectedPolicyId,
  expectedRevision,
  maxAge,
  request = defaultFetch,
) {
  const data = await updateMtastsPolicy(
    domain,
    { confirmation: "refresh-testing-policy", expectedPolicyId, expectedRevision, maxAge },
    request,
  );
  if (
    !isMtastsInitialState(data) ||
    data.state !== "prepared" ||
    data.domain !== domain ||
    data.policy.mode !== "testing" ||
    typeof data.refreshed !== "boolean" ||
    (data.refreshed
      ? data.discovery !== "pending" || data.policy.id === expectedPolicyId
      : data.discovery !== "published" || data.policy.id !== expectedPolicyId)
  )
    throw new Error("The stored MTA-STS response was invalid.");
  return data;
}
async function transitionMtastsPolicy(
  domain,
  confirmation,
  expectedPolicyId,
  expectedRevision,
  expectedMode,
  resultKey,
  request = defaultFetch,
) {
  const data = await updateMtastsPolicy(
    domain,
    { confirmation, expectedPolicyId, expectedRevision },
    request,
  );
  if (
    !isMtastsInitialState(data) ||
    data.state !== "prepared" ||
    data.domain !== domain ||
    data.discovery !== "pending" ||
    data.policy.mode !== expectedMode ||
    data.policy.id === expectedPolicyId ||
    data.policy.revision <= expectedRevision ||
    data[resultKey] !== true
  ) {
    throw new Error("The stored MTA-STS response was invalid.");
  }
  return data;
}
export function promoteMtastsToEnforce(
  domain,
  expectedPolicyId,
  expectedRevision,
  request = defaultFetch,
) {
  return transitionMtastsPolicy(
    domain,
    "promote-to-enforce",
    expectedPolicyId,
    expectedRevision,
    "enforce",
    "promoted",
    request,
  );
}
export function revertMtastsToTesting(
  domain,
  expectedPolicyId,
  expectedRevision,
  request = defaultFetch,
) {
  return transitionMtastsPolicy(
    domain,
    "revert-to-testing",
    expectedPolicyId,
    expectedRevision,
    "testing",
    "reverted",
    request,
  );
}
export async function enforceMtastsBeforeFirstPublication(
  domain,
  expectedPolicyId,
  expectedRevision,
  maxAge,
  request = defaultFetch,
) {
  const data = await updateMtastsPolicy(
    domain,
    {
      confirmation: "enforce-before-first-publication",
      expectedPolicyId,
      expectedRevision,
      maxAge,
    },
    request,
  );
  if (
    !isMtastsInitialState(data) ||
    data.state !== "prepared" ||
    data.domain !== domain ||
    data.discovery !== "pending" ||
    data.policy.mode !== "enforce" ||
    data.policy.id === expectedPolicyId ||
    data.policy.revision <= expectedRevision ||
    data.policy.maxAge !== maxAge ||
    data.enforced !== true
  ) {
    throw new Error("The stored MTA-STS response was invalid.");
  }
  return data;
}
export async function enforceMtastsWithoutReadableIncumbent(
  domain,
  maxAge,
  request = defaultFetch,
) {
  const data = await updateMtastsPolicy(
    domain,
    { confirmation: "enforce-without-readable-incumbent", maxAge },
    request,
  );
  if (
    !isMtastsInitialState(data) ||
    data.state !== "prepared" ||
    data.domain !== domain ||
    data.discovery !== "pending" ||
    data.policy.mode !== "enforce" ||
    data.policy.maxAge !== maxAge ||
    data.enforced !== true
  ) {
    throw new Error("The stored MTA-STS response was invalid.");
  }
  return data;
}
export async function setMtastsEnforceMaxAge(
  domain,
  expectedPolicyId,
  expectedRevision,
  maxAge,
  request = defaultFetch,
) {
  const data = await updateMtastsPolicy(
    domain,
    { confirmation: "set-enforce-max-age", expectedPolicyId, expectedRevision, maxAge },
    request,
  );
  if (
    !isMtastsInitialState(data) ||
    data.state !== "prepared" ||
    data.domain !== domain ||
    data.policy.mode !== "enforce" ||
    data.policy.maxAge !== maxAge ||
    typeof data.changed !== "boolean" ||
    (data.changed
      ? data.discovery !== "pending" || data.policy.id === expectedPolicyId
      : data.discovery !== "published" || data.policy.id !== expectedPolicyId)
  ) {
    throw new Error("The stored MTA-STS response was invalid.");
  }
  return data;
}
export function mtastsInitialReloadKey(domain) {
  return domain === null || domain === undefined
    ? null
    : `${domain.domain}\u0000${domain.isActive ? "active" : "inactive"}\u0000${domain.verification?.checkedAt ?? "unchecked"}`;
}
export function mtastsPreparationNotice(initial) {
  const creation = initial.created ? "now has a stored" : "already has an existing";
  const discovery = initial.discovery === "pending" ? "pending" : "published";
  return `${initial.domain} ${creation} ${initial.policy.mode} policy with ${discovery} discovery state. No DNS record was written; this does not verify HTTPS reachability.`;
}
export function isCurrentMtastsPreparation(
  selectedDomain,
  requestedDomain,
  currentGeneration,
  requestGeneration,
) {
  return selectedDomain === requestedDomain && currentGeneration === requestGeneration;
}
export function isCurrentMtastsPreparationGeneration(currentGeneration, requestGeneration) {
  return currentGeneration === requestGeneration;
}
export async function loadDomainListState(request = defaultFetch) {
  try {
    return {
      status: "ready",
      domains: await loadDomainList(request),
      error: "",
    };
  } catch (cause) {
    return {
      status: "error",
      domains: null,
      error: errorMessage(cause, "Monitored domains could not load."),
    };
  }
}
export async function loadDomainDetailState(domain, request = defaultFetch, signal) {
  try {
    return {
      status: "ready",
      detail: await loadDomainDetail(domain, request, signal),
      error: "",
    };
  } catch (cause) {
    return {
      status: "error",
      detail: null,
      error: errorMessage(cause, "The monitored domain could not load."),
    };
  }
}
export default function DomainManagement({ pathname = "/domains" }) {
  const [enrolledPath, setEnrolledPath] = useState(null);
  const view = domainManagementView(
    enrolledPath?.origin === pathname ? enrolledPath.path : pathname,
  );
  const { kind: viewKind, domain: viewDomain } = view;
  const [domains, setDomains] = useState(null);
  const [domainListError, setDomainListError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(null);
  const [detail, setDetail] = useState(null);
  const [publication, setPublication] = useState(null);
  const authorizationRefresh = useRef(null);
  const mounted = useRef(true);
  const actionGeneration = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      authorizationRefresh.current?.abort();
    };
  }, []);
  const [verified, setVerified] = useState(null);
  const [verifying, setVerifying] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draftDomain, setDraftDomain] = useState("");
  const addValidation = useFormValidation();
  const [ingestMode, setIngestMode] = useState("central");
  const [ingestModeHelpOpen, setIngestModeHelpOpen] = useState(false);
  const [changeDraft, setChangeDraft] = useState(null);
  const [mtastsPreview, setMtastsPreview] = useState(null);
  const [mtastsInitial, setMtastsInitial] = useState(null);
  const [changeConfirmationOpen, setChangeConfirmationOpen] = useState(false);
  const [removeConfirmationOpen, setRemoveConfirmationOpen] = useState(false);
  const routeDomain = viewKind === "detail" ? viewDomain : null;
  const selectedDomain = useRef(routeDomain);
  const mtastsPreparationGeneration = useRef(0);
  selectedDomain.current = routeDomain;
  const refresh = useCallback(async () => {
    setDomains(null);
    setDomainListError("");
    const state = await loadDomainListState();
    if (state.status === "ready") setDomains(state.domains);
    else setDomainListError(state.error);
  }, []);
  const openDomain = useCallback(async (domain, signal) => {
    const state = await loadDomainDetailState(domain, undefined, signal);
    if (signal?.aborted || !mounted.current || selectedDomain.current !== domain) return;
    if (state.status === "error") throw new Error(state.error);
    setDetail(state.detail);
    setChangeDraft(null);
    setMtastsInitial(null);
    setVerified(
      state.detail.verification === null
        ? null
        : { domain, verification: state.detail.verification },
    );
  }, []);
  const loadDetail = useCallback(
    async (domain, signal) => {
      setDetail(null);
      setDetailError("");
      try {
        await openDomain(domain, signal);
      } catch (cause) {
        if (!signal?.aborted)
          setDetailError(errorMessage(cause, "The monitored domain could not load."));
      }
    },
    [openDomain],
  );
  useEffect(() => {
    if (publication?.domain !== routeDomain) return undefined;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    authorizationRefresh.current = controller;
    const generation = actionGeneration.current;
    const isCurrent = () =>
      mounted.current &&
      selectedDomain.current === publication.domain &&
      actionGeneration.current === generation;
    void refreshEnrollmentAuthorization({
      domain: publication.domain,
      publication,
      signal: controller.signal,
      isCurrent,
      request: apiRequest,
      onDetail: (fresh) => {
        setDetail(fresh);
        setVerified({ domain: fresh.domain, verification: fresh.verification });
      },
    }).catch((cause) => {
      if (!controller.signal.aborted && isCurrent())
        setError(errorMessage(cause, "Automatic DNS verification failed. Retry verification."));
    });
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [publication, routeDomain]);
  const mtastsInitialReload = mtastsInitialReloadKey(detail);
  useEffect(() => {
    if (viewKind === "list") void refresh();
  }, [refresh, viewKind]);
  useEffect(() => {
    if (
      viewKind !== "detail" ||
      enrolledPath?.path === `/domains/${encodeURIComponent(viewDomain)}`
    )
      return undefined;
    return scheduleDomainRead((signal) => loadDetail(viewDomain, signal));
  }, [viewKind, viewDomain, loadDetail, enrolledPath]);
  useEffect(() => {
    const domain = detail?.domain ?? null;
    if (domain === null) {
      setMtastsPreview(null);
      setMtastsInitial(null);
      return undefined;
    }
    let cancelled = false;
    setMtastsPreview({ domain, status: "loading" });
    void fetchMtastsPreview(domain)
      .then((data) => {
        if (!cancelled)
          setMtastsPreview(
            isMtastsPreview(data?.preview)
              ? { domain, status: "ready", preview: data.preview }
              : {
                  domain,
                  status: "error",
                  error: "The MTA-STS preview was not returned.",
                },
          );
      })
      .catch((cause) => {
        if (!cancelled)
          setMtastsPreview({
            domain,
            status: "error",
            error: errorMessage(cause, "The preview failed."),
          });
      });
    return () => {
      cancelled = true;
    };
  }, [detail?.domain]);
  useEffect(() => {
    const domain = detail?.domain ?? null;
    if (domain === null) return undefined;
    let cancelled = false;
    setMtastsInitial({ domain, status: "loading" });
    void (async () => {
      const state = await loadMtastsInitialState(domain);
      let journey = null;
      try {
        journey = await fetchDomainSetupJourney(domain);
      } catch {
        // Unknown MX is not permission to offer a policy action.
      }
      if (!cancelled)
        setMtastsInitial({
          ...state,
          applicability: journey?.mtaStsApplicability ?? "unavailable",
          observedMessageCount: journey?.observedMessageCount ?? null,
          journeyReadKey: journey?.policyDomain === domain ? mtastsInitialReload : null,
        });
    })();
    return () => {
      cancelled = true;
    };
  }, [mtastsInitialReload]);
  const run = async (
    action,
    onError = (cause) => setError(errorMessage(cause, "The request failed.")),
  ) => {
    actionGeneration.current += 1;
    authorizationRefresh.current?.abort();
    mtastsPreparationGeneration.current += 1;
    setBusy(true);
    setError("");
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      onError(cause);
    } finally {
      setBusy(false);
    }
  };
  const prepareMtasts = (domain) => {
    actionGeneration.current += 1;
    authorizationRefresh.current?.abort();
    const generation = mtastsPreparationGeneration.current + 1;
    mtastsPreparationGeneration.current = generation;
    const isCurrent = () =>
      isCurrentMtastsPreparation(
        selectedDomain.current,
        domain,
        mtastsPreparationGeneration.current,
        generation,
      );
    setBusy(true);
    setError("");
    setNotice(null);
    void updateMtastsPolicy(domain, { confirmation: "prepare-testing-policy" })
      .then((data) => {
        if (!isCurrent()) return;
        if (!isMtastsInitialState(data)) {
          throw new Error("The stored MTA-STS response was invalid.");
        }
        setMtastsInitial((previous) => ({ ...previous, domain, status: "ready", initial: data }));
        setNotice({ tone: "success", text: mtastsPreparationNotice(data) });
      })
      .catch((cause) => {
        if (isCurrent()) setError(errorMessage(cause, "The request failed."));
      })
      .finally(() => {
        if (isCurrentMtastsPreparationGeneration(mtastsPreparationGeneration.current, generation)) {
          setBusy(false);
        }
      });
  };
  const mutateMtasts = (domain, action, noticeText) => {
    actionGeneration.current += 1;
    authorizationRefresh.current?.abort();
    const generation = mtastsPreparationGeneration.current + 1;
    mtastsPreparationGeneration.current = generation;
    const isCurrent = () =>
      isCurrentMtastsPreparation(
        selectedDomain.current,
        domain,
        mtastsPreparationGeneration.current,
        generation,
      );
    setBusy(true);
    setError("");
    setNotice(null);
    void action()
      .then((data) => {
        if (!isCurrent()) return;
        setMtastsInitial((previous) => ({ ...previous, domain, status: "ready", initial: data }));
        setNotice({ tone: "success", text: noticeText(data) });
      })
      .catch((cause) => {
        if (isCurrent()) setError(errorMessage(cause, "The request failed."));
      })
      .finally(() => {
        if (isCurrentMtastsPreparationGeneration(mtastsPreparationGeneration.current, generation)) {
          setBusy(false);
        }
      });
  };
  const addDomain = (event) => {
    event.preventDefault();
    if (busy) return;
    addValidation.clear();
    const domain = domainInputWithoutUrl(draftDomain);
    setDraftDomain(domain);
    void run(
      async () => {
        const generation = actionGeneration.current;
        const origin = selectedDomain.current;
        const data = await createDomain(domain, ingestMode);
        if (
          !mounted.current ||
          actionGeneration.current !== generation ||
          selectedDomain.current !== origin
        )
          return;
        if (data?.domain?.domain !== domain.toLowerCase().replace(/\.$/u, "")) {
          throw new Error(
            "The added domain could not be confirmed. Check the monitored domain list.",
          );
        }
        setPublication({ domain: data.domain.domain, ...data.authorizationPublication });
        setDetail(data.domain);
        setChangeDraft(null);
        setVerified(null);
        setMtastsInitial(null);
        setDraftDomain("");
        setNotice({
          tone: "success",
          text: `${data.domain.domain} is now monitored. Review the domain-managed records below. External report authorisation is managed by the platform.`,
        });
        const path = `/domains/${encodeURIComponent(data.domain.domain)}`;
        globalThis.history?.replaceState?.(null, "", path);
        setEnrolledPath({ origin: pathname, path });
      },
      (cause) =>
        addValidation.showError(cause, ["domain", "ingestMode"], "The domain could not be added."),
    );
  };
  const verifyDomain = (domain) => {
    setVerifying(true);
    void run(
      async () => {
        const generation = actionGeneration.current;
        const data = await checkDomainDns(domain);
        const isCurrent = () =>
          mounted.current &&
          actionGeneration.current === generation &&
          (selectedDomain.current === null || selectedDomain.current === domain);
        if (!isCurrent()) return;
        if (selectedDomain.current === domain) await openDomain(domain);
        else if (selectedDomain.current === null) await refresh();
        if (!isCurrent()) return;
        setVerified({ domain, verification: data.verification });
        if (data.verification.status === "verified") {
          toast.success(<p role="status">{domain} is verified.</p>);
        } else if (data.verification.status === "incomplete") {
          toast.warning("DNS check complete. Some records still need attention.");
        } else {
          toast.warning("DNS check complete. Some records could not be checked.");
        }
      },
      (cause) =>
        toast.error(
          `DNS verification could not finish. ${errorMessage(cause, "The request failed.")}`,
        ),
    ).finally(() => setVerifying(false));
  };
  const removeDomain = (domain) =>
    void run(async () => {
      const data = await deleteDomain(domain);
      clearRememberedPolicyDomain(domain);
      setDetail(null);
      setChangeDraft(null);
      setVerified(null);
      setMtastsInitial(null);
      setRemoveConfirmationOpen(false);
      setNotice({ tone: "info", text: data.removal.summary });
      navigateTo("/domains");
    });
  const editDraft =
    detail === null
      ? null
      : changeDraft?.domain === detail.domain
        ? changeDraft
        : {
            domain: detail.domain,
            ingestMode: detail.ingestMode,
            isActive: detail.isActive,
            intentionallyNonSending: detail.intentionallyNonSending,
            preview: null,
            acknowledged: false,
          };
  const updateEditDraft = (field, value) => {
    if (detail === null) return;
    setChangeDraft((previous) => {
      const base =
        previous?.domain === detail.domain
          ? previous
          : {
              domain: detail.domain,
              ingestMode: detail.ingestMode,
              isActive: detail.isActive,
              intentionallyNonSending: detail.intentionallyNonSending,
              preview: null,
              acknowledged: false,
            };
      const acknowledgement = field === "acknowledged";
      return {
        ...base,
        [field]: value,
        preview: acknowledgement ? base.preview : null,
        acknowledged: acknowledgement ? value : false,
      };
    });
  };
  const acknowledgeDomainChange = (acknowledged) => {
    updateEditDraft("acknowledged", acknowledged);
    if (acknowledged) setChangeConfirmationOpen(false);
  };
  const previewDomainChange = (domain, requested) =>
    void run(async () => {
      const generation = actionGeneration.current;
      const data = await patchDomain(
        domain,
        buildDomainMutationBody(detail, requested, { preview: true }),
      );
      if (
        !mounted.current ||
        selectedDomain.current !== domain ||
        actionGeneration.current !== generation
      )
        return;
      setChangeConfirmationOpen(false);
      setChangeDraft({
        domain,
        ingestMode: requested.ingestMode,
        isActive: requested.isActive,
        intentionallyNonSending: requested.intentionallyNonSending,
        preview: data.change,
        acknowledged: false,
      });
    });
  const applyDomainChange = (domain, requested) =>
    void run(async () => {
      if (
        detail === null ||
        detail.domain !== domain ||
        !canApplyDomainChange(detail, requested, requested.preview, requested.acknowledged)
      )
        return;
      const generation = actionGeneration.current;
      const changedMode = requested.ingestMode !== detail.ingestMode;
      const data = await patchDomain(
        domain,
        buildDomainMutationBody(detail, requested, {
          acknowledgeAddressChange: changedMode,
        }),
      );
      if (
        !mounted.current ||
        selectedDomain.current !== domain ||
        actionGeneration.current !== generation
      )
        return;
      if (data.authorizationPublication !== null)
        setPublication({ domain, ...data.authorizationPublication });
      setDetail(data.domain);
      setChangeDraft(null);
      setVerified(
        data.domain.verification === null
          ? null
          : { domain, verification: data.domain.verification },
      );
      setNotice({
        tone: "success",
        text: changedMode
          ? `${domain} was updated. The report address changed; publish the DNS changes shown in the preview.`
          : requested.isActive !== detail.isActive
            ? requested.isActive
              ? `${domain} is active again. New reports will be attributed from now on.`
              : `${domain} is inactive. Existing history is retained; deactivation changes attribution here only and does not change DNS.`
            : "Sending intent saved. No DNS records changed.",
      });
      await refresh();
    });
  return (
    <div data-screen="domains">
      {viewKind === "detail" ? (
        <DomainHeader
          domain={viewDomain}
          health={detail ? (detail.health ?? null) : undefined}
          healthFailed={Boolean(detailError)}
        />
      ) : (
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h1 className="text-xl font-medium">
              {viewKind === "add" ? "Add a domain" : "Monitored domains"}
            </h1>
            <p className="text-ink-muted">
              {viewKind === "add"
                ? "Choose how reports reach the platform."
                : "Review domain health, then open a domain when it needs attention."}
            </p>
          </div>
          <div className="flex gap-2">
            {viewKind === "list" ? (
              <>
                <button
                  className={headerActionClass}
                  type="button"
                  aria-label="Refresh monitored domains"
                  onClick={() => void run(refresh)}
                  disabled={busy}
                >
                  Refresh
                </button>
                <a className={headerActionClass} href="/domains/new">
                  Add domain
                </a>
              </>
            ) : (
              <a className={headerActionClass} href="/domains">
                Back to domains
              </a>
            )}
          </div>
        </header>
      )}
      {error && (
        <p className="border-s-2 border-fail bg-surface p-3" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="border-s-2 border-primary bg-accent-soft p-3" role="status">
          {notice.text}
        </p>
      )}
      {viewKind === "list" ? (
        <DomainList
          domains={domains}
          error={domainListError}
          busy={busy}
          onVerify={verifyDomain}
          onRetry={() => void run(refresh)}
        />
      ) : viewKind === "add" ? (
        <DomainAddForm
          busy={busy}
          draftDomain={draftDomain}
          ingestMode={ingestMode}
          ingestModeHelpOpen={ingestModeHelpOpen}
          validation={addValidation}
          onSubmit={addDomain}
          onDomainChange={(value) => {
            addValidation.clearField("domain");
            setDraftDomain(value);
          }}
          onIngestModeChange={(value) => {
            addValidation.clearField("ingestMode");
            setIngestMode(value);
          }}
          onHelpToggle={() => setIngestModeHelpOpen((open) => !open)}
          onHelpDismiss={() => setIngestModeHelpOpen(false)}
        />
      ) : detail === null ? (
        <DomainDetailLoadState error={detailError} onRetry={() => void loadDetail(viewDomain)} />
      ) : (
        <DomainDetail
          detail={{
            ...detail,
            authorizationPublication: publication?.domain === detail.domain ? publication : null,
            observedMessageCount:
              mtastsInitial?.domain === detail.domain ? mtastsInitial.observedMessageCount : null,
          }}
          verification={verified?.domain === detail.domain ? verified.verification : null}
          busy={busy}
          verifying={verifying}
          onVerify={() => verifyDomain(detail.domain)}
          onRemove={() => removeDomain(detail.domain)}
          editDraft={editDraft}
          onEditChange={updateEditDraft}
          onPreviewChange={() => previewDomainChange(detail.domain, editDraft)}
          onApplyChange={() => applyDomainChange(detail.domain, editDraft)}
          sendingIntentEvidence={
            mtastsInitial?.journeyReadKey === mtastsInitialReload ? mtastsInitial : null
          }
          onReviewSendingIntent={(intentionallyNonSending) => {
            if (!busy && !hasDomainChanges(detail, editDraft)) {
              previewDomainChange(detail.domain, { ...editDraft, intentionallyNonSending });
            }
          }}
          mtastsPreview={mtastsPreview?.domain === detail.domain ? mtastsPreview : null}
          mtastsInitial={mtastsInitial?.domain === detail.domain ? mtastsInitial : null}
          onPrepareMtasts={() => prepareMtasts(detail.domain)}
          onConfirmMtastsPublished={(expectedPolicyId, expectedRevision) =>
            mutateMtasts(
              detail.domain,
              () => confirmMtastsPublished(detail.domain, expectedPolicyId, expectedRevision),
              (data) =>
                data.confirmed
                  ? "Discovery matched the stored policy id and is now marked published. No DNS record was written."
                  : "Discovery was already marked published. No DNS record was written.",
            )
          }
          onRefreshMtasts={(expectedPolicyId, expectedRevision, maxAge) =>
            mutateMtasts(
              detail.domain,
              () => refreshMtastsTesting(detail.domain, expectedPolicyId, expectedRevision, maxAge),
              (data) =>
                data.refreshed
                  ? "The new testing body is stored and publicly served with pending discovery. Read it back before changing DNS."
                  : "The policy body was unchanged. No DNS record was written.",
            )
          }
          onPromoteMtasts={(expectedPolicyId, expectedRevision) =>
            mutateMtasts(
              detail.domain,
              () => promoteMtastsToEnforce(detail.domain, expectedPolicyId, expectedRevision),
              () =>
                "The enforce body is stored and publicly served with pending discovery. Read it back before changing DNS.",
            )
          }
          onRevertMtasts={(expectedPolicyId, expectedRevision) =>
            mutateMtasts(
              detail.domain,
              () => revertMtastsToTesting(detail.domain, expectedPolicyId, expectedRevision),
              () =>
                "The testing body is stored and publicly served with pending discovery. Read it back before changing DNS.",
            )
          }
          onEnforceMtastsBeforeFirstPublication={(expectedPolicyId, expectedRevision, maxAge) =>
            mutateMtasts(
              detail.domain,
              () =>
                enforceMtastsBeforeFirstPublication(
                  detail.domain,
                  expectedPolicyId,
                  expectedRevision,
                  maxAge,
                ),
              () =>
                "The enforce body is stored and publicly served with pending discovery. Read it back before changing DNS.",
            )
          }
          onEnforceMtastsWithoutReadableIncumbent={(maxAge) =>
            mutateMtasts(
              detail.domain,
              () => enforceMtastsWithoutReadableIncumbent(detail.domain, maxAge),
              () =>
                "The initial enforce body is stored and publicly served with pending discovery. Read it back before changing DNS.",
            )
          }
          onSetMtastsEnforceMaxAge={(expectedPolicyId, expectedRevision, maxAge) =>
            mutateMtasts(
              detail.domain,
              () =>
                setMtastsEnforceMaxAge(detail.domain, expectedPolicyId, expectedRevision, maxAge),
              (data) =>
                data.changed
                  ? "The new enforce body is stored and publicly served with pending discovery. Read it back before changing DNS."
                  : "The policy body was unchanged. No DNS record was written.",
            )
          }
          onAcknowledge={acknowledgeDomainChange}
          changeConfirmationOpen={changeConfirmationOpen}
          onOpenChangeConfirmation={() => setChangeConfirmationOpen(true)}
          onCancelChangeConfirmation={() => setChangeConfirmationOpen(false)}
          removeConfirmationOpen={removeConfirmationOpen}
          onOpenRemoveConfirmation={() => setRemoveConfirmationOpen(true)}
          onCancelRemoveConfirmation={() => setRemoveConfirmationOpen(false)}
        />
      )}
    </div>
  );
}
