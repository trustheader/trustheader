import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import AppShell, { drawerFocusTarget } from '../../src/client/app-shell.jsx';
import { resolveAppRoute } from '../../src/client/routes.js';

describe('authenticated application shell', () => {
  it('mounts the first-run and domain-management SPA paths', () => {
    expect(resolveAppRoute('/')).toBe('/');
    expect(resolveAppRoute('/domains')).toBe('/domains');
    expect(resolveAppRoute('/domains/new')).toBe('/domains/new');
    expect(resolveAppRoute('/domains/example.invalid')).toBe(
      '/domains/:domain',
    );
    expect(resolveAppRoute('/reports')).toBe('/reports');
    expect(resolveAppRoute('/assessments')).toBe('/assessments');
    expect(resolveAppRoute('/sources')).toBe('/sources');
    expect(resolveAppRoute('/sources/2001%3Adb8%3A%3A1')).toBe(
      '/sources/:source',
    );
    expect(resolveAppRoute('/tls')).toBe('/tls');
    expect(resolveAppRoute('/alerts')).toBe('/alerts');
    expect(resolveAppRoute('/rollout')).toBe('/rollout');
    expect(resolveAppRoute('/diagnostics')).toBe('/diagnostics');
  });

  it('mounts every read surface behind the authenticated SPA shell', () => {
    for (const [pathname, search] of [
      ['/reports', '?policyDomain=example.invalid'],
      ['/assessments', '?policyDomain=example.invalid'],
      ['/sources', ''],
      ['/sources/192.0.2.1', ''],
      ['/tls', '?policyDomain=example.invalid'],
      ['/alerts', ''],
    ]) {
      const markup = renderToStaticMarkup(
        createElement(AppShell, { pathname, search }),
      );

      expect(markup).toContain(
        pathname === '/alerts' ? 'Loading alerts' : 'Loading product data',
      );
      expect(markup).toContain('href="/reports');
      expect(markup).toContain('href="/assessments');
      expect(markup).toContain('href="/sources"');
      expect(markup).toContain('href="/tls');
      expect(markup).toContain('href="/alerts"');
    }
  });

  it('does not query a domain surface without an explicit domain', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, { pathname: '/reports' }),
    );

    expect(markup).toContain('Choose a policy domain');
    expect(markup).toContain('Domain onboarding remains unavailable');
  });

  it('preserves the selected policy domain across domain-scoped navigation', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, {
        pathname: '/reports',
        search: '?policyDomain=Example.Invalid',
      }),
    );

    expect(markup).toContain('href="/reports?policyDomain=Example.Invalid"');
    expect(markup).toContain(
      'href="/assessments?policyDomain=Example.Invalid"',
    );
    expect(markup).toContain('href="/tls?policyDomain=Example.Invalid"');
  });

  it('renders an accessible first-run walkthrough', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, { pathname: '/' }),
    );

    expect(markup).toContain('Skip to main content');
    expect(markup).toContain('aria-label="Primary navigation"');
    expect(markup).toContain('Start by adding a monitored domain');
    expect(markup).toContain('Add a monitored domain');
    expect(markup).toContain('first data may take several days');
    expect(markup).toContain('Lightkeep');
    expect(markup).toContain('aria-label="Open navigation"');
    expect(markup).toContain('Monitoring');
    expect(markup).toContain('Policy');
    expect(markup).toContain('Automation');
    expect(markup).toContain('Platform');
  });

  it('wraps keyboard focus within the narrow navigation drawer', () => {
    const first = { focus: () => undefined };
    const middle = { focus: () => undefined };
    const last = { focus: () => undefined };
    const inside = new Set([first, middle, last]);
    const container = { contains: (element) => inside.has(element) };
    const focusable = [first, middle, last];

    expect(drawerFocusTarget(last, container, focusable, false)).toBe(first);
    expect(drawerFocusTarget(first, container, focusable, true)).toBe(last);
    expect(drawerFocusTarget(middle, container, focusable, false)).toBeNull();
    expect(drawerFocusTarget({}, container, focusable, false)).toBe(first);
    expect(drawerFocusTarget({}, container, focusable, true)).toBe(last);
  });

  it('mounts a live domain-management surface with a real add control', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, { pathname: '/domains/new' }),
    );

    expect(markup).toContain('Configure monitored domains');
    expect(markup).toContain('Central routing');
    expect(markup).toContain('Per-domain routing');
    expect(markup).toContain('<button type="submit">Add domain</button>');
    expect(markup).not.toContain('does not create or edit a monitored domain');
    expect(markup).not.toContain('Copy record unavailable');
  });
});
