import { AsyncLocalStorage } from "node:async_hooks";

import type { AssessmentContext, Check, CheckCategory, Finding } from "../shared/types";

const assessmentRunScope = new AsyncLocalStorage<Map<object, unknown>>();

/**
 * Returns a per-run store associated with `key` when executing inside
 * `CheckRegistry.run`, or `undefined` outside an assessment run.
 */
export function getAssessmentRunStore<T>(key: object, create: () => T): T | undefined {
  const scope = assessmentRunScope.getStore();
  if (scope === undefined) {
    return undefined;
  }
  const existing = scope.get(key);
  if (existing !== undefined) {
    return existing as T;
  }
  const created = create();
  scope.set(key, created);
  return created;
}

export const CHECK_CATEGORIES: readonly CheckCategory[] = [
  "spf",
  "dkim",
  "dmarc",
  "mx",
  "dnssec",
  "tls",
  "bimi",
  "hygiene",
];

const CHECK_ID_PATTERN = new RegExp(`^(${CHECK_CATEGORIES.join("|")})-[a-z0-9]+(?:-[a-z0-9]+)*$`);

const EXECUTION_ERROR_DETAIL = "Check execution failed.";
const PREREQUISITE_SKIP_DETAIL = "Skipped because a prerequisite check could not be completed.";

export interface CheckPlugin {
  readonly check: Check;
  readonly prerequisites: readonly string[];
}

export interface CheckRegistry {
  readonly checks: readonly Check[];
  readonly plugins: readonly CheckPlugin[];
  run(context: AssessmentContext, options?: CheckRegistryRunOptions): Promise<Finding[]>;
}

export interface CheckRegistryRunOptions {
  readonly signal?: AbortSignal;
  readonly onCheckStart?: (checkId: string) => void;
}

/**
 * Wraps a Check with registry-only metadata, keeping the frozen domain
 * interface stable for individual check implementations.
 */
export function defineCheck(check: Check, prerequisites: readonly string[] = []): CheckPlugin {
  return Object.freeze({
    check,
    prerequisites: Object.freeze([...prerequisites]),
  });
}

/**
 * Registry-index ownership: the statically imported module map belongs to one
 * dedicated wiring owner. Keep that index separate from this reusable registry
 * implementation so parallel check lanes never edit the same integration file.
 */
export function createCheckRegistry(moduleMap: Readonly<Record<string, unknown>>): CheckRegistry {
  const plugins = discoverPlugins(moduleMap);
  const orderedPlugins = topologicallyOrder(plugins);

  return Object.freeze({
    checks: Object.freeze(orderedPlugins.map(({ check }) => check)),
    plugins: Object.freeze(orderedPlugins),
    async run(
      context: AssessmentContext,
      options: CheckRegistryRunOptions = {},
    ): Promise<Finding[]> {
      return assessmentRunScope.run(new Map<object, unknown>(), async () => {
        const findings = new Map<string, Finding>();

        for (const plugin of orderedPlugins) {
          if (isAborted(options.signal)) {
            break;
          }
          const blocked = plugin.prerequisites.some((prerequisiteId) => {
            const status = findings.get(prerequisiteId)?.status;
            return status === "skipped" || status === "error";
          });

          if (blocked) {
            findings.set(plugin.check.id, {
              checkId: plugin.check.id,
              status: "skipped",
              observed: null,
              expected: null,
              detail: PREREQUISITE_SKIP_DETAIL,
            });
            continue;
          }

          options.onCheckStart?.(plugin.check.id);
          try {
            const result: unknown = await settleBeforeAbort(
              plugin.check.run(context),
              options.signal,
            );
            findings.set(
              plugin.check.id,
              normalizeFinding(plugin.check.id, result) ?? executionErrorFinding(plugin.check.id),
            );
          } catch {
            if (isAborted(options.signal)) {
              break;
            }
            findings.set(plugin.check.id, executionErrorFinding(plugin.check.id));
          }
        }

        if (isAborted(options.signal)) {
          return orderedPlugins.flatMap(({ check }) => {
            const finding = findings.get(check.id);
            return finding === undefined ? [] : [finding];
          });
        }
        return orderedPlugins.map(({ check }) => {
          const finding = findings.get(check.id);
          if (finding === undefined) {
            throw new Error(`Missing finding for check "${check.id}".`);
          }
          return finding;
        });
      });
    },
  });
}

function settleBeforeAbort<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return operation;
  if (signal.aborted) {
    return Promise.reject(new Error("Assessment execution was aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error("Assessment execution was aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void operation.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error("Assessment check execution failed."));
      },
    );
  });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function discoverPlugins(moduleMap: Readonly<Record<string, unknown>>): CheckPlugin[] {
  const plugins = Object.entries(moduleMap)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([moduleId, moduleNamespace]) => {
      if (!isRecord(moduleNamespace) || !("default" in moduleNamespace)) {
        throw new Error(`Check module "${moduleId}" has no default export.`);
      }

      return validatePlugin(moduleId, moduleNamespace.default);
    });

  const checkIds = new Set<string>();
  for (const plugin of plugins) {
    const { id } = plugin.check;
    if (checkIds.has(id)) {
      throw new Error(`Duplicate check ID "${id}".`);
    }
    checkIds.add(id);
  }

  for (const plugin of plugins) {
    for (const prerequisiteId of plugin.prerequisites) {
      if (!checkIds.has(prerequisiteId)) {
        throw new Error(
          `Check "${plugin.check.id}" has an unknown prerequisite "${prerequisiteId}".`,
        );
      }
    }
  }

  return plugins;
}

function validatePlugin(moduleId: string, value: unknown): CheckPlugin {
  if (!isRecord(value) || !("check" in value) || !("prerequisites" in value)) {
    throw new Error(`Check module "${moduleId}" has a malformed default export.`);
  }

  const { check, prerequisites } = value;
  if (!Array.isArray(prerequisites) || !prerequisites.every(isString)) {
    throw new Error(`Check module "${moduleId}" has invalid prerequisites.`);
  }

  validateCheck(moduleId, check);
  return Object.freeze({
    check,
    prerequisites: Object.freeze([...prerequisites]),
  });
}

function validateCheck(moduleId: string, value: unknown): asserts value is Check {
  if (!isRecord(value)) {
    throw new Error(`Check module "${moduleId}" has an invalid check.`);
  }

  const { id, category, severity, title, rationale, remediation, run } = value;
  if (
    !isString(id) ||
    !isCheckCategory(category) ||
    !isValidCheckId(id, category) ||
    (severity !== "critical" && severity !== "warn" && severity !== "info") ||
    !isString(title) ||
    !isString(rationale) ||
    !isString(remediation) ||
    typeof run !== "function"
  ) {
    throw new Error(`Check module "${moduleId}" has an invalid check.`);
  }
}

function topologicallyOrder(plugins: readonly CheckPlugin[]): CheckPlugin[] {
  const byId = new Map(plugins.map((plugin) => [plugin.check.id, plugin]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const plugin of plugins) {
    inDegree.set(plugin.check.id, plugin.prerequisites.length);
    for (const prerequisiteId of plugin.prerequisites) {
      const prerequisiteDependents = dependents.get(prerequisiteId) ?? [];
      prerequisiteDependents.push(plugin.check.id);
      dependents.set(prerequisiteId, prerequisiteDependents);
    }
  }

  const ready = [...inDegree.entries()]
    .filter(([, degree]) => degree === 0)
    .map(([id]) => id)
    .sort();
  const ordered: CheckPlugin[] = [];

  while (ready.length > 0) {
    const id = ready.shift();
    if (id === undefined) {
      throw new Error("Topological ordering lost a ready check.");
    }

    const plugin = byId.get(id);
    if (plugin === undefined) {
      throw new Error(`Missing registered check "${id}".`);
    }
    ordered.push(plugin);

    for (const dependentId of (dependents.get(id) ?? []).sort()) {
      const degree = inDegree.get(dependentId);
      if (degree === undefined) {
        throw new Error(`Missing dependency state for check "${dependentId}".`);
      }

      const nextDegree = degree - 1;
      inDegree.set(dependentId, nextDegree);
      if (nextDegree === 0) {
        insertSorted(ready, dependentId);
      }
    }
  }

  if (ordered.length !== plugins.length) {
    throw new Error("Check prerequisite graph contains a cycle.");
  }

  return ordered;
}

function insertSorted(ids: string[], id: string): void {
  const index = ids.findIndex((candidate) => candidate.localeCompare(id) > 0);
  if (index === -1) {
    ids.push(id);
    return;
  }
  ids.splice(index, 0, id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function normalizeFinding(checkId: string, value: unknown): Finding | null {
  if (
    !isRecord(value) ||
    !isString(value.checkId) ||
    !isFindingStatus(value.status) ||
    !isNullableString(value.observed) ||
    !isNullableString(value.expected) ||
    !isNullableString(value.detail)
  ) {
    return null;
  }

  return {
    checkId,
    status: value.status,
    observed: value.observed,
    expected: value.expected,
    detail: value.detail,
  };
}

function executionErrorFinding(checkId: string): Finding {
  return {
    checkId,
    status: "error",
    observed: null,
    expected: null,
    detail: EXECUTION_ERROR_DETAIL,
  };
}

function isFindingStatus(value: unknown): value is Finding["status"] {
  return (
    value === "pass" ||
    value === "fail" ||
    value === "warn" ||
    value === "info" ||
    value === "skipped" ||
    value === "error"
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

function isCheckCategory(value: unknown): value is CheckCategory {
  return isString(value) && CHECK_CATEGORIES.includes(value as CheckCategory);
}

function isValidCheckId(id: string, category: CheckCategory): boolean {
  return CHECK_ID_PATTERN.test(id) && id.startsWith(`${category}-`);
}
