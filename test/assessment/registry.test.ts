import { describe, expect, it, vi } from 'vitest';

import {
  createCheckRegistry,
  defineCheck,
  type CheckPlugin,
} from '../../src/assessment/registry';
import type { Check, CheckCategory, Finding } from '../../src/shared/types';

function check(
  id: string,
  category: CheckCategory = 'spf',
  run: Check['run'] = () => Promise.resolve(passingFinding(id)),
): Check {
  return {
    id,
    category,
    severity: 'warn',
    title: `${id} title`,
    rationale: `${id} rationale`,
    remediation: `${id} remediation`,
    run,
  };
}

function finding(checkId: string, status: Finding['status'] = 'pass'): Finding {
  return {
    checkId,
    status,
    observed: null,
    expected: null,
    detail: null,
  };
}

function passingFinding(checkId: string): Finding {
  return finding(checkId);
}

function moduleMap(
  ...plugins: readonly CheckPlugin[]
): Record<string, unknown> {
  return Object.fromEntries(
    plugins.map((plugin) => [plugin.check.id, { default: plugin }]),
  );
}

describe('check registry discovery', () => {
  it('discovers default plugin exports from a static module map', async () => {
    const registry = createCheckRegistry(
      moduleMap(
        defineCheck(check('dmarc-policy', 'dmarc')),
        defineCheck(check('spf-record', 'spf')),
      ),
    );

    expect(registry.checks.map(({ id }) => id)).toEqual([
      'dmarc-policy',
      'spf-record',
    ]);
    await expect(registry.run({})).resolves.toEqual([
      passingFinding('dmarc-policy'),
      passingFinding('spf-record'),
    ]);
  });

  it.each([
    [
      'duplicate IDs',
      {
        first: { default: defineCheck(check('spf-record')) },
        second: { default: defineCheck(check('spf-record')) },
      },
      'Duplicate check ID "spf-record".',
    ],
    [
      'an invalid ID',
      { invalid: { default: defineCheck(check('not-an-id')) } },
      'Check module "invalid" has an invalid check.',
    ],
    [
      'a category prefix mismatch',
      {
        mismatch: {
          default: defineCheck(check('dmarc-policy', 'spf')),
        },
      },
      'Check module "mismatch" has an invalid check.',
    ],
    [
      'a missing default export',
      { missing: {} },
      'Check module "missing" has no default export.',
    ],
    [
      'a malformed default export',
      { malformed: { default: {} } },
      'Check module "malformed" has a malformed default export.',
    ],
  ] as const)('rejects %s at startup', (_caseName, modules, message) => {
    expect(() => createCheckRegistry(modules)).toThrow(message);
  });

  it('rejects a prerequisite that does not resolve to a registered check', () => {
    expect(() =>
      createCheckRegistry(
        moduleMap(defineCheck(check('spf-record'), ['dmarc-policy'])),
      ),
    ).toThrow('Check "spf-record" has an unknown prerequisite "dmarc-policy".');
  });

  it('rejects cyclic prerequisites at startup', () => {
    expect(() =>
      createCheckRegistry(
        moduleMap(
          defineCheck(check('spf-record'), ['dmarc-policy']),
          defineCheck(check('dmarc-policy', 'dmarc'), ['spf-record']),
        ),
      ),
    ).toThrow('Check prerequisite graph contains a cycle.');
  });
});

describe('check registry execution', () => {
  it.each(['pass', 'fail', 'warn', 'info'] as const)(
    'runs a dependent when its prerequisite returns %s',
    async (prerequisiteStatus) => {
      const dependentRun = vi.fn(() =>
        Promise.resolve(passingFinding('dmarc-policy')),
      );
      const registry = createCheckRegistry(
        moduleMap(
          defineCheck(check('dmarc-policy', 'dmarc', dependentRun), [
            'spf-record',
          ]),
          defineCheck(
            check('spf-record', 'spf', () =>
              Promise.resolve(finding('spf-record', prerequisiteStatus)),
            ),
          ),
        ),
      );

      await expect(registry.run({})).resolves.toEqual([
        finding('spf-record', prerequisiteStatus),
        passingFinding('dmarc-policy'),
      ]);
      expect(dependentRun).toHaveBeenCalledOnce();
    },
  );

  it.each(['skipped', 'error'] as const)(
    'skips a dependent when its prerequisite returns %s',
    async (prerequisiteStatus) => {
      const dependentRun = vi.fn(() =>
        Promise.resolve(passingFinding('dmarc-policy')),
      );
      const registry = createCheckRegistry(
        moduleMap(
          defineCheck(check('dmarc-policy', 'dmarc', dependentRun), [
            'spf-record',
          ]),
          defineCheck(
            check('spf-record', 'spf', () =>
              Promise.resolve(finding('spf-record', prerequisiteStatus)),
            ),
          ),
        ),
      );

      await expect(registry.run({})).resolves.toEqual([
        finding('spf-record', prerequisiteStatus),
        {
          checkId: 'dmarc-policy',
          status: 'skipped',
          observed: null,
          expected: null,
          detail:
            'Skipped because a prerequisite check could not be completed.',
        },
      ]);
      expect(dependentRun).not.toHaveBeenCalled();
    },
  );

  it('records a safe error finding and continues unrelated checks', async () => {
    const unrelatedRun = vi.fn(() =>
      Promise.resolve(passingFinding('dmarc-policy')),
    );
    const registry = createCheckRegistry(
      moduleMap(
        defineCheck(
          check('spf-record', 'spf', () =>
            Promise.reject(new Error('sensitive resolver failure')),
          ),
        ),
        defineCheck(check('dmarc-policy', 'dmarc', unrelatedRun)),
      ),
    );

    await expect(registry.run({})).resolves.toEqual([
      {
        checkId: 'dmarc-policy',
        status: 'pass',
        observed: null,
        expected: null,
        detail: null,
      },
      {
        checkId: 'spf-record',
        status: 'error',
        observed: null,
        expected: null,
        detail: 'Check execution failed.',
      },
    ]);
    expect(unrelatedRun).toHaveBeenCalledOnce();
  });

  it('records a safe error finding when a check returns malformed data', async () => {
    const registry = createCheckRegistry(
      moduleMap(
        defineCheck(
          check('spf-record', 'spf', () => Promise.resolve(undefined as never)),
        ),
      ),
    );

    await expect(registry.run({})).resolves.toEqual([
      {
        checkId: 'spf-record',
        status: 'error',
        observed: null,
        expected: null,
        detail: 'Check execution failed.',
      },
    ]);
  });

  it('normalizes a valid finding to the permanent executed check ID', async () => {
    const registry = createCheckRegistry(
      moduleMap(
        defineCheck(
          check('spf-record', 'spf', () =>
            Promise.resolve(passingFinding('dmarc-foreign')),
          ),
        ),
      ),
    );

    await expect(registry.run({})).resolves.toEqual([
      passingFinding('spf-record'),
    ]);
  });

  it('runs dependencies before dependents and otherwise orders by permanent ID', async () => {
    const calls: string[] = [];
    const run =
      (id: string): Check['run'] =>
      () => {
        calls.push(id);
        return Promise.resolve(passingFinding(id));
      };
    const registry = createCheckRegistry({
      zulu: {
        default: defineCheck(check('spf-zulu', 'spf', run('spf-zulu'))),
      },
      dependent: {
        default: defineCheck(
          check('dmarc-dependent', 'dmarc', run('dmarc-dependent')),
          ['spf-zulu'],
        ),
      },
      alpha: {
        default: defineCheck(check('dmarc-alpha', 'dmarc', run('dmarc-alpha'))),
      },
    });

    await registry.run({});

    expect(calls).toEqual(['dmarc-alpha', 'spf-zulu', 'dmarc-dependent']);
  });
});
