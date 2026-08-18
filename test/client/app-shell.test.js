import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import AppShell from '../../src/client/app-shell.jsx';
import { resolveAppRoute } from '../../src/client/routes.js';

describe('authenticated application shell', () => {
  it('mounts the first-run and domain-management SPA paths', () => {
    expect(resolveAppRoute('/')).toBe('/');
    expect(resolveAppRoute('/domains')).toBe('/domains');
    expect(resolveAppRoute('/domains/new')).toBe('/domains/new');
    expect(resolveAppRoute('/domains/example.invalid')).toBe(
      '/domains/:domain',
    );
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
  });

  it('shows configuration and no-data states without claiming a mutation', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, { pathname: '/domains/new' }),
    );

    expect(markup).toContain('Add or edit a domain');
    expect(markup).toContain('Central routing');
    expect(markup).toContain('Per-domain routing');
    expect(markup).toContain('Copy record unavailable');
    expect(markup).toContain('Misconfigured · action needed');
    expect(markup).toContain('Import a backfill');
    expect(markup).toContain('Removing a domain');
    expect(markup).toContain('does not create or edit a monitored domain');
  });
});
