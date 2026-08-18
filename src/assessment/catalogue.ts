import type { CheckRegistry } from './registry';
import type { Check } from '../shared/types';

export interface CheckCatalogueEntry {
  readonly id: string;
  readonly category: Check['category'];
  readonly title: string;
  readonly severity: Check['severity'];
  readonly whatItInspects: string;
  readonly rationale: string;
  readonly severityJustification: string;
  readonly remediation: string;
  readonly prerequisites: readonly string[];
}

export class CheckCatalogueValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Check catalogue validation failed: ${issues.join(' ')}`);
    this.name = 'CheckCatalogueValidationError';
  }
}

export function createCheckCatalogue(
  registry: CheckRegistry,
): readonly CheckCatalogueEntry[] {
  const prerequisites = new Map(
    registry.plugins.map((plugin) => [
      plugin.check.id,
      Object.freeze([...plugin.prerequisites].sort()),
    ]),
  );
  const checks = [...registry.checks].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  const issues: string[] = [];
  for (const check of checks) {
    if (check.title.trim() === '') issues.push(`${check.id} has no title.`);
    if (check.rationale.trim() === '')
      issues.push(`${check.id} has no rationale.`);
    if (check.remediation.trim() === '')
      issues.push(`${check.id} has no remediation.`);
    if (!prerequisites.has(check.id))
      issues.push(`${check.id} has no registry plugin metadata.`);
  }
  const checkIds = new Set(checks.map(({ id }) => id));
  for (const plugin of registry.plugins) {
    if (!checkIds.has(plugin.check.id)) {
      issues.push(`${plugin.check.id} has plugin metadata but no check.`);
    }
  }
  if (issues.length > 0) {
    throw new CheckCatalogueValidationError(Object.freeze(issues));
  }

  return Object.freeze(
    checks.map((check) =>
      Object.freeze({
        id: check.id,
        category: check.category,
        title: check.title,
        severity: check.severity,
        whatItInspects: check.title,
        rationale: check.rationale,
        severityJustification: check.rationale,
        remediation: check.remediation,
        prerequisites: prerequisites.get(check.id) ?? Object.freeze([]),
      }),
    ),
  );
}

export function renderCheckCatalogueMarkdown(registry: CheckRegistry): string {
  const entries = createCheckCatalogue(registry);
  const lines = [
    '# Check catalogue',
    '',
    `Generated from ${String(entries.length)} registered checks.`,
  ];
  for (const entry of entries) {
    lines.push(
      '',
      `## ${entry.title} (\`${entry.id}\`)`,
      '',
      `- Category: \`${entry.category}\``,
      `- Severity: \`${entry.severity}\``,
      `- Prerequisites: ${entry.prerequisites.length === 0 ? 'None' : entry.prerequisites.map((id) => `\`${id}\``).join(', ')}`,
      '',
      '### What it inspects',
      entry.whatItInspects,
      '',
      '### Why it matters and severity justification',
      entry.severityJustification,
      '',
      '### Remediation',
      entry.remediation,
    );
  }
  return `${lines.join('\n')}\n`;
}
