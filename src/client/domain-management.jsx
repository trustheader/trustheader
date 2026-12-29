import { buttonVariants } from "@m7kni/ui";
import { navigate, resolveAppRoute } from "./routes.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { clearRememberedPolicyDomain } from "./app-shell.jsx";
import { parseDomain } from "../shared/domain.ts";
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
  DomainAddOutcomes,
  domainInputWithoutUrl,
  IngestModeDisclosure,
  parseBatchDomains,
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
  isProviderDnsPublication,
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
  publishProviderDns,
  updateMtastsPolicy,
} from "./domain-management/requests.js";
import { domainSectionHref } from "./domain-sections.js";
import { FormValidationError, useFormValidation } from "./form-validation.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { parameter, safeDecode, useLoad } from "./surface-shared.jsx";

const providerDnsAnnouncement = {
  confirmed: "DNS publication confirmed by DNS read-back.",
  unconfirmed: "DNS publication unconfirmed. Wait for propagation and verify DNS again.",
  "zone-not-in-scope": "DNS publication out of scope. Publish the records manually.",
  "raw-records": "DNS publication needs manual fallback. The DNS provider was unavailable.",
};

export { delegationExitHref } from "./domain-management/header.jsx";
export {
  buildDomainMutationBody,
  canApplyDomainChange,
  copyValueForRecord,
  DomainAddForm,
  DomainAddOutcomes,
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
  parseBatchDomains,
};
export const domainSurfaceHref = (surface, domain) =>
  `/${surface}?policyDomain=${encodeURIComponent(domain)}`;
export function domainManagementView(pathname) {
  if (resolveAppRoute(pathname) === "/domains/new") return { kind: "add", domain: null };
  if (pathname.startsWith("/domains/")) {
    const encoded = pathname.slice("/domains/".length).split("/")[0];
    const decoded = encoded === "" ? "" : safeDecode(encoded);
    return decoded === "" ? { kind: "list", domain: null } : { kind: "detail", domain: decoded };
  }
  return { kind: "list", domain: null };
}

const headerActionClass = buttonVariants({ variant: "outline" });
export async function loadDomainList(request = defaultFetch, signal = undefined) {
  const data = await fetchDomains(request, signal);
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
function outcomeErrorMessage(cause, fallback) {
  if (cause instanceof FormValidationError) {
    const detailMessage = cause.detail?.domain ?? cause.detail?.ingestMode;
    if (typeof detailMessage === "string" && detailMessage.trim() !== "") return detailMessage;
  }
  return cause instanceof Error && cause.message.trim() !== "" ? cause.message : fallback;
}
function addedOutcomeDetail(mode, publication) {
  const modeName = mode === "per-zone" ? "Per-domain routing" : "Central routing";
  if (publication?.status === "denied" || publication?.status === "unavailable") {
    return `${modeName}. Platform external authorisation is ${publication.status}; open records for details.`;
  }
  return `${modeName}. Ready to review DNS records.`;
}
function upsertAddOutcome(previous, nextOutcome) {
  const key = nextOutcome.domain.toLowerCase();
  const index = previous.findIndex((item) => item.domain.toLowerCase() === key);
  if (index === -1) return [...previous, nextOutcome];
  return previous.map((item, itemIndex) => (itemIndex === index ? nextOutcome : item));
}
export async function loadMtastsInitialState(domain, request = defaultFetch, signal = undefined) {
  try {
    const data = await fetchMtastsPolicy(domain, request, signal);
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
const readDomainList = (signal) => loadDomainList(defaultFetch, signal);
async function readMtastsPreview(domain, signal) {
  const data = await fetchMtastsPreview(domain, signal);
  if (!isMtastsPreview(data?.preview)) throw new Error("The MTA-STS preview was not returned.");
  return data.preview;
}
// The stored policy and what the setup journey says about the domain. Each can fail without the other,
// so this never rejects and the page shows what it has.
async function readMtastsInitial(domain, journeyReadKey, signal) {
  const state = await loadMtastsInitialState(domain, defaultFetch, signal);
  let journey = null;
  try {
    journey = await fetchDomainSetupJourney(domain, signal);
  } catch {
    // Unknown MX is not permission to offer a policy action.
  }
  return {
    ...state,
    applicability: journey?.mtaStsApplicability ?? "unavailable",
    observedMessageCount: journey?.observedMessageCount ?? null,
    journeyReadKey: journey?.policyDomain === domain ? journeyReadKey : null,
  };
}
export default function DomainManagement({
  pathname = "/domains",
  search = globalThis.location?.search ?? "",
  onDomainScope = undefined,
  onDomainRemoved = clearRememberedPolicyDomain,
}) {
  const announce = useStatusAnnouncement();
  // A domain added on this page. It is shown at its own address without reading it again.
  const [enrolled, setEnrolled] = useState(null);
  const view = domainManagementView(enrolled?.origin === pathname ? enrolled.path : pathname);
  const { kind: viewKind, domain: viewDomain } = view;
  const routeDomain = viewKind === "detail" ? viewDomain : null;
  const list = useLoad(viewKind === "list" ? readDomainList : null);
  const loadedDetail = useLoad(
    useMemo(() => {
      if (routeDomain === null) return null;
      if (enrolled?.detail.domain === routeDomain) return async () => enrolled.detail;
      return (signal) => loadDomainDetail(routeDomain, defaultFetch, signal);
    }, [routeDomain, enrolled]),
  );
  const detail = loadedDetail.data ?? null;
  const detailDomain = detail?.domain ?? null;
  useEffect(() => {
    if (detailDomain !== null) onDomainScope?.(detailDomain);
  }, [detailDomain, onDomainScope]);
  const loadedPreview = useLoad(
    useMemo(
      () => (detailDomain === null ? null : (signal) => readMtastsPreview(detailDomain, signal)),
      [detailDomain],
    ),
  );
  const mtastsPreview =
    detail === null
      ? null
      : { status: loadedPreview.status, preview: loadedPreview.data, error: loadedPreview.detail };
  const mtastsInitialReload = mtastsInitialReloadKey(detail);
  const loadedInitial = useLoad(
    useMemo(
      () =>
        mtastsInitialReload === null
          ? null
          : (signal) => readMtastsInitial(detailDomain, mtastsInitialReload, signal),
      [detailDomain, mtastsInitialReload],
    ),
  );
  const mtastsInitial =
    detail === null ? null : (loadedInitial.data ?? { status: loadedInitial.status });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(null);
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
  // The last check of this domain. Without one, the loaded domain has its own verification.
  const [verified, setVerified] = useState(null);
  const [verifying, setVerifying] = useState(false);
  const [publishingProviderDns, setPublishingProviderDns] = useState(false);
  const [providerPublication, setProviderPublication] = useState(null);
  const [busy, setBusy] = useState(false);
  const [addMode, setAddMode] = useState("single");
  const [draftDomain, setDraftDomain] = useState(() =>
    viewKind === "add" ? (parseDomain(parameter(search, "domain"), { minLabels: 2 }) ?? "") : "",
  );
  const [draftDomains, setDraftDomains] = useState("");
  const [addOutcomes, setAddOutcomes] = useState([]);
  const [batchProgress, setBatchProgress] = useState(null);
  const addValidation = useFormValidation();
  const [ingestMode, setIngestMode] = useState("central");
  const [ingestModeHelpOpen, setIngestModeHelpOpen] = useState(false);
  const [changeDraft, setChangeDraft] = useState(null);
  const [changeConfirmationOpen, setChangeConfirmationOpen] = useState(false);
  const [removeConfirmationOpen, setRemoveConfirmationOpen] = useState(false);
  const selectedDomain = useRef(routeDomain);
  const mtastsPreparationGeneration = useRef(0);
  const domainInputRef = useRef(null);
  const domainsInputRef = useRef(null);
  const outcomesHeadingRef = useRef(null);
  const pendingFocusTarget = useRef(null);
  selectedDomain.current = routeDomain;
  useEffect(() => {
    if (busy || pendingFocusTarget.current === null) return;
    const target = pendingFocusTarget.current;
    pendingFocusTarget.current = null;
    if (target === "domain") domainInputRef.current?.focus();
    else if (target === "outcomes") outcomesHeadingRef.current?.focus();
  }, [busy, addOutcomes]);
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
        loadedDetail.setData(fresh);
        setVerified(null);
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
        loadedInitial.setData((previous) => ({ ...previous, status: "ready", initial: data }));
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
        loadedInitial.setData((previous) => ({ ...previous, status: "ready", initial: data }));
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
  const submitSingleDomain = async (domainValue) => {
    const data = await createDomain(domainValue, ingestMode);
    if (data?.domain?.domain !== domainValue.toLowerCase().replace(/\.$/u, "")) {
      throw new Error("The added domain could not be confirmed. Check the monitored domain list.");
    }
    return data;
  };
  const handleAddModeChange = (nextMode) => {
    if (busy || nextMode === addMode) return;
    addValidation.clear();
    setError("");
    if (nextMode === "multiple" && draftDomains.trim() === "" && draftDomain.trim() !== "") {
      setDraftDomains(domainInputWithoutUrl(draftDomain));
    }
    setAddMode(nextMode);
  };
  const addDomain = (event) => {
    event.preventDefault();
    if (busy) return;
    if (addMode === "multiple") {
      addBatchDomains(event);
      return;
    }
    addValidation.clear();
    const domain = domainInputWithoutUrl(draftDomain);
    setDraftDomain(domain);
    void run(
      async () => {
        const generation = actionGeneration.current;
        const origin = selectedDomain.current;
        const data = await submitSingleDomain(domain);
        if (
          !mounted.current ||
          actionGeneration.current !== generation ||
          selectedDomain.current !== origin
        )
          return;
        setPublication({ domain: data.domain.domain, ...data.authorizationPublication });
        setChangeDraft(null);
        setVerified({ domain: data.domain.domain, verification: null });
        setDraftDomain("");
        setNotice({
          tone: "success",
          text: `${data.domain.domain} is now monitored. Review the domain-managed records below. External report authorisation is managed by the platform.`,
          setupJourneyHref: domainSectionHref(data.domain.domain, "journey"),
        });
        const path = `/domains/${encodeURIComponent(data.domain.domain)}`;
        globalThis.history?.replaceState?.(null, "", path);
        setEnrolled({ origin: pathname, path, detail: data.domain });
      },
      (cause) =>
        addValidation.showError(cause, ["domain", "ingestMode"], "The domain could not be added."),
    );
  };
  const addAnotherDomain = () => {
    if (busy) return;
    addValidation.clear();
    const domain = domainInputWithoutUrl(draftDomain);
    setDraftDomain(domain);
    if (domain === "") {
      addValidation.showError(
        new FormValidationError("Enter a domain such as example.invalid.", {
          domain: "Enter a domain such as example.invalid.",
        }),
        ["domain"],
        "The domain could not be added.",
      );
      return;
    }
    void run(
      async () => {
        const generation = actionGeneration.current;
        const origin = selectedDomain.current;
        const data = await submitSingleDomain(domain);
        if (
          !mounted.current ||
          actionGeneration.current !== generation ||
          selectedDomain.current !== origin
        )
          return;
        setDraftDomain("");
        setAddOutcomes((previous) =>
          upsertAddOutcome(previous, {
            domain: data.domain.domain,
            ingestMode,
            status: "added",
            detail: addedOutcomeDetail(ingestMode, data.authorizationPublication),
          }),
        );
        pendingFocusTarget.current = "domain";
        setNotice({
          tone: "success",
          text: `${data.domain.domain} added. Enter another domain or open its records below.`,
        });
      },
      (cause) =>
        addValidation.showError(cause, ["domain", "ingestMode"], "The domain could not be added."),
    );
  };
  const addBatchDomains = (event) => {
    event.preventDefault();
    if (busy) return;
    addValidation.clear();
    const parsed = parseBatchDomains(draftDomains);
    if (parsed.error !== "") {
      addValidation.showError(
        new FormValidationError(parsed.error, { domains: parsed.error }),
        ["domains"],
        parsed.error,
      );
      return;
    }
    void run(async () => {
      const generation = actionGeneration.current;
      const origin = selectedDomain.current;
      const isCurrent = () =>
        mounted.current &&
        actionGeneration.current === generation &&
        selectedDomain.current === origin;
      const batchOutcomes = [];
      const failedRaw = [];
      try {
        for (const [index, entry] of parsed.entries.entries()) {
          if (!isCurrent()) return;
          setBatchProgress({
            completed: index,
            total: parsed.entries.length,
            currentDomain: entry.domain,
          });
          try {
            const data = await submitSingleDomain(entry.domain);
            if (!isCurrent()) return;
            const outcome = {
              domain: data.domain.domain,
              ingestMode,
              status: "added",
              detail: addedOutcomeDetail(ingestMode, data.authorizationPublication),
            };
            batchOutcomes.push(outcome);
            setAddOutcomes((previous) => upsertAddOutcome(previous, outcome));
          } catch (cause) {
            if (!isCurrent()) return;
            const outcome = {
              domain: entry.normalized,
              ingestMode,
              status: "failed",
              detail: outcomeErrorMessage(cause, "The domain could not be added."),
            };
            batchOutcomes.push(outcome);
            failedRaw.push(entry.raw);
            setAddOutcomes((previous) => upsertAddOutcome(previous, outcome));
          }
        }
      } finally {
        if (mounted.current && actionGeneration.current === generation) setBatchProgress(null);
      }
      if (!isCurrent()) return;
      setDraftDomains(failedRaw.join("\n"));
      const addedCount = batchOutcomes.filter((item) => item.status === "added").length;
      const failedCount = batchOutcomes.length - addedCount;
      pendingFocusTarget.current = "outcomes";
      setNotice({
        tone: failedCount > 0 && addedCount === 0 ? "info" : "success",
        text:
          failedCount === 0
            ? `Added ${addedCount} ${addedCount === 1 ? "domain" : "domains"}. Open any domain below to review its DNS records.`
            : `Added ${addedCount} of ${batchOutcomes.length} ${batchOutcomes.length === 1 ? "domain" : "domains"}; ${failedCount} could not be added. Review the outcomes below.`,
      });
    });
  };
  const verifyDomain = (domain) => {
    const generation = actionGeneration.current + 1;
    const isCurrent = () =>
      mounted.current &&
      actionGeneration.current === generation &&
      (selectedDomain.current === null || selectedDomain.current === domain);
    setVerifying(true);
    void run(
      async () => {
        const data = await checkDomainDns(domain);
        if (!isCurrent()) return;
        if (selectedDomain.current === domain) {
          const fresh = await loadDomainDetail(domain);
          if (!isCurrent()) return;
          loadedDetail.setData(fresh);
          setChangeDraft(null);
        } else {
          list.retry();
        }
        setVerified({ domain, verification: data.verification });
        if (data.verification.status === "verified") {
          toast.success(<p role="status">{domain} is verified.</p>);
        } else if (data.verification.status === "incomplete") {
          toast.warning("DNS check complete. Some records still need attention.");
        } else {
          toast.warning("DNS check complete. Some records could not be checked.");
        }
      },
      (cause) => {
        if (isCurrent()) {
          setError(
            `DNS verification could not finish. ${errorMessage(cause, "The request failed.")}`,
          );
        }
      },
    ).finally(() => setVerifying(false));
  };
  const publishDomainDns = (domain) => {
    const expectedGeneration = actionGeneration.current + 1;
    const isCurrent = () =>
      mounted.current &&
      actionGeneration.current === expectedGeneration &&
      selectedDomain.current === domain;
    setPublishingProviderDns(true);
    setProviderPublication(null);
    void run(
      async () => {
        const data = await publishProviderDns(domain);
        if (!isCurrent()) return;
        if (!isProviderDnsPublication(data?.publication)) {
          throw new Error("The provider DNS publication response was invalid.");
        }
        setProviderPublication({
          domain,
          status: data.publication.status,
          publication: data.publication,
        });
        announce(providerDnsAnnouncement[data.publication.status]);
        if (data.publication.status === "confirmed") {
          try {
            const verifiedData = await checkDomainDns(domain);
            if (!isCurrent()) return;
            const fresh = await loadDomainDetail(domain);
            if (!isCurrent()) return;
            loadedDetail.setData(fresh);
            setChangeDraft(null);
            setVerified({ domain, verification: verifiedData.verification });
          } catch {
            // Keep the provider outcome; independent verification can be retried manually.
          }
        }
      },
      (cause) => {
        if (isCurrent()) {
          setProviderPublication({
            domain,
            status: "error",
            error: errorMessage(cause, "Provider DNS publication failed."),
          });
        }
      },
    ).finally(() => {
      if (mounted.current) setPublishingProviderDns(false);
    });
  };
  const removeDomain = (domain) =>
    void run(async () => {
      const data = await deleteDomain(domain);
      onDomainRemoved(domain);
      setChangeDraft(null);
      setProviderPublication(null);
      setRemoveConfirmationOpen(false);
      setNotice({ tone: "info", text: data.removal.summary });
      navigate("/domains");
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
      loadedDetail.setData(data.domain);
      setChangeDraft(null);
      setVerified(null);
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
    });
  return (
    <div data-screen="domains">
      {viewKind === "detail" ? (
        <DomainHeader
          domain={viewDomain}
          health={detail ? (detail.health ?? null) : undefined}
          healthFailed={loadedDetail.status === "error"}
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
                  onClick={() => void run(async () => list.retry())}
                  disabled={busy}
                >
                  Refresh
                </button>
                <a className={buttonVariants()} href="/domains/new">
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
          {notice.setupJourneyHref && (
            <>
              {" "}
              <a
                className="font-medium underline underline-offset-2"
                href={notice.setupJourneyHref}
              >
                Open setup journey
              </a>
            </>
          )}
        </p>
      )}
      {viewKind === "list" ? (
        <DomainList
          domains={list.data ?? null}
          error={list.detail}
          busy={busy}
          onVerify={verifyDomain}
          onRetry={() => void run(async () => list.retry())}
        />
      ) : viewKind === "add" ? (
        <>
          <DomainAddForm
            busy={busy}
            addMode={addMode}
            onAddModeChange={handleAddModeChange}
            draftDomain={draftDomain}
            draftDomains={draftDomains}
            ingestMode={ingestMode}
            ingestModeHelpOpen={ingestModeHelpOpen}
            domainInputRef={domainInputRef}
            domainsInputRef={domainsInputRef}
            batchProgress={batchProgress}
            validation={addValidation}
            onSubmit={addDomain}
            onAddAnother={addAnotherDomain}
            onDomainChange={(value) => {
              addValidation.clearField("domain");
              setDraftDomain(value);
            }}
            onDomainsChange={(value) => {
              addValidation.clearField("domains");
              setDraftDomains(value);
            }}
            onIngestModeChange={(value) => {
              addValidation.clearField("ingestMode");
              setIngestMode(value);
            }}
            onHelpToggle={() => setIngestModeHelpOpen((open) => !open)}
            onHelpDismiss={() => setIngestModeHelpOpen(false)}
          />
          <DomainAddOutcomes
            outcomes={addOutcomes}
            busy={busy}
            headingRef={outcomesHeadingRef}
            onClear={() => setAddOutcomes([])}
          />
        </>
      ) : detail === null ? (
        <DomainDetailLoadState error={loadedDetail.detail} onRetry={loadedDetail.retry} />
      ) : (
        <DomainDetail
          detail={{
            ...detail,
            authorizationPublication: publication?.domain === detail.domain ? publication : null,
            observedMessageCount: mtastsInitial?.observedMessageCount,
          }}
          verification={
            verified?.domain === detail.domain ? verified.verification : detail.verification
          }
          busy={busy}
          verifying={verifying}
          publishingProviderDns={publishingProviderDns}
          providerPublication={
            providerPublication?.domain === detail.domain ? providerPublication : null
          }
          onVerify={() => verifyDomain(detail.domain)}
          onPublishProviderDns={() => publishDomainDns(detail.domain)}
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
          mtastsPreview={mtastsPreview}
          mtastsInitial={mtastsInitial}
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
