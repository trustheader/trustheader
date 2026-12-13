import { StatusWord } from "@m7kni/ui";
import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import {
  Button,
  calloutClass,
  ErrorState,
  FieldError,
  RouteLoadingState,
} from "./shell-primitives.jsx";
import { readJsonResponse } from "./surface-shared.jsx";

export async function loadRoles(request = defaultFetch, signal = undefined) {
  const response = await request("/api/v1/roles", {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await readJsonResponse(response, { fallbackError: "Roles could not be loaded." });
  if (!isRoles(body.data)) {
    throw new Error("Roles could not be loaded.");
  }
  return body.data;
}

export async function assignIdentityRole(identityKey, role, request = defaultFetch) {
  const response = await request(`/api/v1/roles/${encodeURIComponent(identityKey.trim())}`, {
    method: "PUT",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ role }),
  });
  const body = await readJsonResponse(response, {
    fallbackError: "The role assignment could not be saved.",
  });
  if (!isAssignment(body.data?.assignment)) {
    throw new Error("The role assignment could not be saved.");
  }
  return body.data.assignment;
}

export async function removeIdentityRole(identityKey, request = defaultFetch) {
  const response = await request(`/api/v1/roles/${encodeURIComponent(identityKey)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  const body = await readJsonResponse(response, {
    fallbackError: "The role assignment could not be removed.",
  });
  if (typeof body.data?.removed !== "boolean") {
    throw new Error("The role assignment could not be removed.");
  }
  return body.data.removed;
}

export default function RolesPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading", roles: null, error: "" });
  const [identityKey, setIdentityKey] = useState("");
  const [role, setRole] = useState("viewer");
  const [selectedIdentityKey, setSelectedIdentityKey] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  const refresh = useCallback(
    async (signal = undefined) => {
      setState({ status: "loading", roles: null, error: "" });
      try {
        const roles = await loadRoles(request, signal);
        if (!signal?.aborted) setState({ status: "ready", roles, error: "" });
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") return;
        setState({
          status: "error",
          roles: null,
          error: error instanceof Error ? error.message : "Roles could not be loaded.",
        });
      }
    },
    [request],
  );

  useEffect(() => {
    const controller = new globalThis.AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh, retryToken]);

  function resetEditor() {
    setIdentityKey("");
    setRole("viewer");
    setSelectedIdentityKey(null);
    setConfirmingRemove(false);
    setState((current) => ({ ...current, error: "" }));
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || identityKey.trim() === "") return;
    setBusy(true);
    setConfirmingRemove(false);
    try {
      const assignment = await assignIdentityRole(identityKey, role, request);
      setIdentityKey(assignment.identityKey);
      setRole(assignment.role);
      setSelectedIdentityKey(assignment.identityKey);
      await refresh();
    } catch (error) {
      setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : "The role assignment could not be saved.",
      }));
    } finally {
      setBusy(false);
    }
  }

  async function removeSelectedAssignment() {
    if (busy || selectedIdentityKey === null) return;
    setBusy(true);
    try {
      await removeIdentityRole(selectedIdentityKey, request);
      setIdentityKey("");
      setRole("viewer");
      setSelectedIdentityKey(null);
      setConfirmingRemove(false);
      await refresh();
    } catch (error) {
      setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : "The role assignment could not be removed.",
      }));
    } finally {
      setBusy(false);
    }
  }

  if (state.status === "loading") {
    return (
      <section className="grid min-w-0 gap-6 text-ink" data-screen="roles" data-v2-list="roles">
        <RouteLoadingState label="Loading access roles" />
      </section>
    );
  }
  if (state.status === "error" && state.roles === null) {
    return (
      <section className="grid min-w-0 gap-6 text-ink" data-screen="roles" data-v2-list="roles">
        <ErrorState
          title="Access roles could not load"
          action={
            <Button
              aria-label="Retry loading access roles"
              onClick={() => setRetryToken((current) => current + 1)}
            >
              Try again
            </Button>
          }
        >
          {state.error}
        </ErrorState>
      </section>
    );
  }

  return (
    <RolesView
      busy={busy}
      confirmingRemove={confirmingRemove}
      error={state.error}
      identityKey={identityKey}
      onCancelEdit={resetEditor}
      onCancelRemove={() => setConfirmingRemove(false)}
      onIdentityKeyChange={(next) => {
        setIdentityKey(next);
        setSelectedIdentityKey(null);
        setConfirmingRemove(false);
      }}
      onRemove={removeSelectedAssignment}
      onRequestRemove={() => setConfirmingRemove(true)}
      onRoleChange={setRole}
      onSelectAssignment={(assignment) => {
        setIdentityKey(assignment.identityKey);
        setRole(assignment.role);
        setSelectedIdentityKey(assignment.identityKey);
        setConfirmingRemove(false);
      }}
      onSubmit={submit}
      role={role}
      roles={state.roles}
      selectedIdentityKey={selectedIdentityKey}
    />
  );
}

export function RolesView({
  roles,
  identityKey = "",
  role = "viewer",
  error = "",
  selectedIdentityKey = null,
  busy = false,
  confirmingRemove = false,
  onIdentityKeyChange = () => undefined,
  onRoleChange = () => undefined,
  onSelectAssignment = () => undefined,
  onCancelEdit = () => undefined,
  onRequestRemove = () => undefined,
  onCancelRemove = () => undefined,
  onSubmit = () => undefined,
  onRemove = () => undefined,
}) {
  const selectedAssignment =
    roles.assignments.find((assignment) => assignment.identityKey === selectedIdentityKey) ?? null;
  const isEditing = selectedAssignment !== null;

  return (
    <section
      aria-labelledby="roles-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="roles"
      data-v2-list="roles"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Administration
        </p>
        <h1 className="text-lg font-semibold text-ink" id="roles-heading">
          Access and roles
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Admins manage roles. Operators can change product configuration except role assignments.
          Viewers have read-only access.
        </p>
      </header>

      {roles.authorizationBootstrapOpen ? (
        <section
          aria-label="Authorization bootstrap warning"
          className={calloutClass({ tone: "warn" })}
          role="alert"
        >
          <h2 className="text-sm font-semibold text-ink">Authorization is bootstrap-open</h2>
          <p className="mt-1 text-sm text-ink-soft">
            No configured administrator identities or stored role assignments exist, so every valid
            Access identity is temporarily an admin.
          </p>
        </section>
      ) : null}

      <section
        aria-labelledby="current-identity-heading"
        className="grid gap-2 border-y border-border bg-surface px-6 py-4"
      >
        <h2 className="text-sm font-semibold text-ink" id="current-identity-heading">
          Current identity
        </h2>
        <p className="text-sm text-ink-soft">
          <code className="font-mono text-xs text-ink">{roles.currentIdentity.identityKey}</code>
        </p>
        <RoleWord role={roles.currentIdentity.role} />
      </section>

      <section className="grid gap-3 border-y border-border bg-surface px-6 py-4">
        <h2 className="text-sm font-semibold text-ink">Configured administrator identities</h2>
        {roles.configuredAdmins.length === 0 ? (
          <p className="text-sm text-ink-soft">No identities are configured through the secret.</p>
        ) : (
          <ul className="grid gap-1 text-sm text-ink-soft">
            {roles.configuredAdmins.map((key) => (
              <li key={key}>
                <code className="font-mono text-xs text-ink">{key}</code>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="grid gap-3">
        <header>
          <h2 className="text-sm font-semibold text-ink">Stored role assignments</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Select an assignment to edit its role without exposing a per-row action menu.
          </p>
        </header>
        {roles.assignments.length === 0 ? (
          <p className={calloutClass({ className: "text-sm text-ink-soft" })}>
            No stored role assignments.
          </p>
        ) : (
          <div
            aria-label="Scrollable stored role assignments"
            className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            role="region"
            tabIndex={0}
          >
            <table className="w-full min-w-[36rem] border-collapse text-sm text-ink-soft">
              <caption className="sr-only">Persisted identity roles</caption>
              <thead className="text-left text-xs font-medium text-ink-muted">
                <tr>
                  <th className={tableHeadFirstClass} scope="col">
                    Identity
                  </th>
                  <th className={tableHeadClass} scope="col">
                    Role
                  </th>
                  <th className={tableHeadLastClass} scope="col">
                    Updated
                  </th>
                </tr>
              </thead>
              <tbody>
                {roles.assignments.map((assignment) => (
                  <tr
                    className="border-t border-border hover:bg-hover"
                    data-role-assignment={assignment.identityKey}
                    key={assignment.identityKey}
                  >
                    <th className={tableCellFirstClass} scope="row">
                      <button
                        aria-label={"Edit role for " + assignment.identityKey}
                        aria-pressed={selectedIdentityKey === assignment.identityKey}
                        className="border-0 bg-transparent font-mono text-xs font-medium text-ink underline decoration-strong underline-offset-4 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                        disabled={busy}
                        onClick={() => onSelectAssignment(assignment)}
                        type="button"
                      >
                        {assignment.identityKey}
                      </button>
                    </th>
                    <td className={tableCellClass}>
                      <RoleWord role={assignment.role} />
                    </td>
                    <td className={tableCellLastClass}>
                      <Timestamp
                        className="font-mono text-xs text-ink-muted"
                        value={assignment.updatedAt}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <form
        aria-label={isEditing ? "Edit role assignment" : "Assign a role"}
        className="grid gap-4 border-y border-border bg-surface px-6 py-5"
        onSubmit={onSubmit}
      >
        <div>
          <h2 className="text-sm font-semibold text-ink">Role editor</h2>
          <p className="mt-1 text-sm text-ink-soft">
            {isEditing
              ? "Update or remove the selected stored assignment."
              : "Assign a role to an identity key or service-token common name."}
          </p>
        </div>
        <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="role-identity-key">
          Identity key
          <input
            className={controlClass}
            disabled={busy}
            id="role-identity-key"
            onChange={(event) => onIdentityKeyChange(event.currentTarget.value)}
            placeholder="user@example.invalid or service-token common_name"
            readOnly={isEditing}
            required
            value={identityKey}
          />
        </label>
        <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="role-editor-role">
          Role
          <select
            className={controlClass}
            disabled={busy}
            id="role-editor-role"
            onChange={(event) => onRoleChange(event.currentTarget.value)}
            value={role}
          >
            <option value="viewer">Viewer</option>
            <option value="operator">Operator</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} type="submit">
            {busy ? "Saving…" : "Save role"}
          </Button>
          {isEditing ? (
            <>
              <Button disabled={busy} intent="outline" onClick={onCancelEdit} type="button">
                New assignment
              </Button>
              {confirmingRemove ? null : (
                <Button
                  disabled={busy}
                  intent="destructive"
                  onClick={onRequestRemove}
                  type="button"
                >
                  Remove role assignment
                </Button>
              )}
            </>
          ) : null}
        </div>
        {isEditing && confirmingRemove ? (
          <div
            aria-label="Confirm role assignment removal"
            className={calloutClass({ tone: "fail", density: "compact", className: "grid gap-3" })}
            role="alert"
          >
            <p className="text-sm text-ink">
              Remove the stored role assignment for{" "}
              <code className="font-mono text-xs">{selectedAssignment.identityKey}</code>?
            </p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} intent="destructive" onClick={onRemove} type="button">
                {busy ? "Removing…" : "Confirm remove"}
              </Button>
              <Button disabled={busy} intent="outline" onClick={onCancelRemove} type="button">
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
      </form>
      {error !== "" ? <FieldError className="text-sm">{error}</FieldError> : null}
    </section>
  );
}

function RoleWord({ role }) {
  if (role === "viewer") {
    return (
      <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em] text-ink-muted">
        ○ VIEWER
      </span>
    );
  }
  if (role === "operator") {
    return (
      <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em] text-ink-muted">
        ○ OPERATOR
      </span>
    );
  }
  return <StatusWord note={role} status="ok" />;
}

const controlClass =
  "h-7 min-h-0 min-w-0 rounded-sm border border-strong bg-raised px-2 py-0 font-mono text-xs text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableHeadFirstClass = tableHeadClass + " pl-6";
const tableHeadLastClass = tableHeadClass + " pr-6";
const tableCellClass = "h-9 px-2 py-3 text-sm text-ink";
const tableCellFirstClass = tableCellClass + " pl-6 text-left";
const tableCellLastClass = tableCellClass + " pr-6";

function isRoles(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.authorizationBootstrapOpen === "boolean" &&
    Array.isArray(value.configuredAdmins) &&
    value.configuredAdmins.every((entry) => typeof entry === "string") &&
    Array.isArray(value.assignments) &&
    value.assignments.every(isAssignment) &&
    value.currentIdentity !== null &&
    typeof value.currentIdentity === "object" &&
    typeof value.currentIdentity.identityKey === "string" &&
    isRole(value.currentIdentity.role)
  );
}

function isAssignment(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.identityKey === "string" &&
    isRole(value.role) &&
    typeof value.updatedAt === "string" &&
    typeof value.updatedBy === "string"
  );
}

function isRole(value) {
  return value === "admin" || value === "operator" || value === "viewer";
}
