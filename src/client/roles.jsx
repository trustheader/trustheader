import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, Panel, StatusPill } from "./design-system.jsx";
import { Timestamp } from "./presentation.jsx";

export async function loadRoles(request = defaultFetch) {
  const response = await request("/api/v1/roles", { headers: { accept: "application/json" } });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || !isRoles(body.data)) {
    throw new Error(body?.error?.message ?? "Roles could not be loaded.");
  }
  return body.data;
}

export async function assignIdentityRole(identityKey, role, request = defaultFetch) {
  const response = await request(`/api/v1/roles/${encodeURIComponent(identityKey.trim())}`, {
    method: "PUT",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ role }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || !isAssignment(body.data?.assignment)) {
    throw new Error(body?.error?.message ?? "The role assignment could not be saved.");
  }
  return body.data.assignment;
}

export async function removeIdentityRole(identityKey, request = defaultFetch) {
  const response = await request(`/api/v1/roles/${encodeURIComponent(identityKey)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || typeof body.data?.removed !== "boolean") {
    throw new Error(body?.error?.message ?? "The role assignment could not be removed.");
  }
  return body.data.removed;
}

export default function RolesPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading", roles: null, error: "" });
  const [identityKey, setIdentityKey] = useState("");
  const [role, setRole] = useState("viewer");
  const [retryToken, setRetryToken] = useState(0);

  const refresh = useCallback(async () => {
    setState({ status: "loading", roles: null, error: "" });
    try {
      setState({ status: "ready", roles: await loadRoles(request), error: "" });
    } catch (error) {
      setState({
        status: "error",
        roles: null,
        error: error instanceof Error ? error.message : "Roles could not be loaded.",
      });
    }
  }, [request]);

  useEffect(() => {
    void refresh();
  }, [refresh, retryToken]);

  async function submit(event) {
    event.preventDefault();
    if (identityKey.trim() === "") return;
    try {
      await assignIdentityRole(identityKey, role, request);
      setIdentityKey("");
      await refresh();
    } catch (error) {
      setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : "The role assignment could not be saved.",
      }));
    }
  }

  if (state.status === "loading") return <p role="status">Loading access roles…</p>;
  if (state.status === "error" && state.roles === null) {
    return (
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
    );
  }
  return (
    <RolesView
      roles={state.roles}
      identityKey={identityKey}
      role={role}
      error={state.error}
      onIdentityKeyChange={setIdentityKey}
      onRoleChange={setRole}
      onSubmit={submit}
      onRemove={async (key) => {
        try {
          await removeIdentityRole(key, request);
          await refresh();
        } catch (error) {
          setState((current) => ({
            ...current,
            error:
              error instanceof Error ? error.message : "The role assignment could not be removed.",
          }));
        }
      }}
    />
  );
}

export function RolesView({
  roles,
  identityKey = "",
  role = "viewer",
  error = "",
  onIdentityKeyChange = () => undefined,
  onRoleChange = () => undefined,
  onSubmit = () => undefined,
  onRemove = () => undefined,
}) {
  return (
    <section aria-label="Access and roles" data-screen="roles">
      <h1>Access and roles</h1>
      <p>
        Admins manage roles. Operators can change product configuration except role assignments.
        Viewers have read-only access.
      </p>
      {roles.authorizationBootstrapOpen ? (
        <Panel variant="warning" role="alert" aria-label="Authorization bootstrap warning">
          <h2>Authorization is bootstrap-open</h2>
          <p>
            No configured administrator identities or stored role assignments exist, so every valid
            Access identity is temporarily an admin.
          </p>
        </Panel>
      ) : null}
      <Panel aria-label="Current access identity">
        <h2>Current identity</h2>
        <p>
          <code>{roles.currentIdentity.identityKey}</code>{" "}
          <StatusPill tone={roles.currentIdentity.role === "admin" ? "success" : "neutral"}>
            {roles.currentIdentity.role}
          </StatusPill>
        </p>
      </Panel>
      <Panel as="form" aria-label="Assign a role" onSubmit={onSubmit}>
        <h2>Assign a role</h2>
        <label>
          Identity key
          <input
            value={identityKey}
            onChange={(event) => onIdentityKeyChange(event.currentTarget.value)}
            placeholder="user@example.invalid or service-token common_name"
            required
          />
        </label>
        <label>
          Role
          <select value={role} onChange={(event) => onRoleChange(event.currentTarget.value)}>
            <option value="viewer">Viewer</option>
            <option value="operator">Operator</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <Button type="submit">Save role</Button>
      </Panel>
      {error !== "" ? <p role="alert">{error}</p> : null}
      <h2>Configured administrator identities</h2>
      {roles.configuredAdmins.length === 0 ? (
        <p>No identities are configured through the secret.</p>
      ) : (
        <ul>
          {roles.configuredAdmins.map((key) => (
            <li key={key}>
              <code>{key}</code>
            </li>
          ))}
        </ul>
      )}
      <h2>Stored role assignments</h2>
      {roles.assignments.length === 0 ? (
        <p>No stored role assignments.</p>
      ) : (
        <table>
          <caption>Persisted identity roles</caption>
          <thead>
            <tr>
              <th scope="col">Identity</th>
              <th scope="col">Role</th>
              <th scope="col">Updated</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {roles.assignments.map((assignment) => (
              <tr key={assignment.identityKey}>
                <th scope="row">
                  <code>{assignment.identityKey}</code>
                </th>
                <td>{assignment.role}</td>
                <td>
                  <Timestamp value={assignment.updatedAt} />
                </td>
                <td>
                  <Button onClick={() => void onRemove(assignment.identityKey)}>Remove</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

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
