import { expect, test } from '@playwright/test';

import { navigateToAppReadyState } from './app-ready.mjs';
import { readHarnessEnvironment } from './harness-environment.mjs';

const narrowViewport = { width: 390, height: 844 };

test.describe('authenticated product surfaces on a narrow viewport', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(narrowViewport);
  });

  test('keeps each completed screen visible without horizontal page overflow', async ({
    page,
  }) => {
    const policyDomain = await firstMonitoredDomain(page);
    const surfaces = [
      { path: '/', screen: 'overview', heading: 'Overview' },
      { path: '/domains', screen: 'domains', heading: 'Monitored domains' },
      {
        path: `/reports?policyDomain=${encodeURIComponent(policyDomain)}`,
        screen: 'reports',
        heading: 'Reports',
      },
      {
        path: `/assessments?policyDomain=${encodeURIComponent(policyDomain)}`,
        screen: 'assessments',
        heading: policyDomain,
      },
      {
        path: '/sources',
        screen: 'sources',
        heading: 'Sources by network',
      },
      {
        path: `/tls?policyDomain=${encodeURIComponent(policyDomain)}`,
        screen: 'tls',
        heading:
          /^(Reported TLS delivery|No TLS delivery reports were received in this range)$/u,
      },
      {
        path: '/alerts',
        screen: 'alerts',
        heading: 'Alerts & notifications',
      },
      {
        path: '/rollout',
        screen: 'rollout',
        heading: 'Rollout & enforcement',
      },
      {
        path: '/diagnostics',
        screen: 'diagnostics',
        heading: 'Diagnostics',
      },
    ];

    for (const surface of surfaces) {
      const response = await navigateToAppReadyState(page, surface.path);
      expect(response).not.toBeNull();
      expect(response?.ok()).toBe(true);

      const screen = page.locator(`[data-screen="${surface.screen}"]`);
      await expect(screen).toBeVisible();
      await expect(
        (surface.screen === 'domains'
          ? screen.locator('.page-heading')
          : screen
        ).getByRole('heading', { name: surface.heading, exact: true }),
      ).toBeVisible();
      await expectNoHorizontalPageOverflow(page);
    }
  });

  test('keeps source inventory scale visible for in-page and standalone drilldowns', async ({
    page,
  }) => {
    await navigateToAppReadyState(page, '/sources');
    const inventory = page.locator('[data-screen="sources"]');
    const sourceRows = inventory.locator('[role="listitem"]');
    const sourceLinks = inventory.locator('a[href^="/sources/"]');

    await expect
      .poll(async () => {
        const rowCount = await sourceRows.count();
        return rowCount > 0 && (await sourceLinks.count()) === rowCount;
      })
      .toBe(true);
    const rowCount = await sourceRows.count();
    expect(await sourceLinks.count()).toBe(rowCount);

    const firstSource = sourceLinks.first();
    const standaloneHref = await firstSource.getAttribute('href');
    expect(standaloneHref).toMatch(/^\/sources\/[^/]+$/u);

    const allowsModifiedClick = await firstSource.evaluate((element) => {
      let applicationPreventedDefault = true;
      /** @param {MouseEvent} event */
      const suppressNavigation = (event) => {
        applicationPreventedDefault = event.defaultPrevented;
        event.preventDefault();
      };
      globalThis.document.addEventListener('click', suppressNavigation, {
        once: true,
      });
      const event = new globalThis.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
      });
      element.dispatchEvent(event);
      return !applicationPreventedDefault;
    });
    expect(allowsModifiedClick).toBe(true);

    await firstSource.click();
    await expect(page).toHaveURL(/\/sources$/u);
    await expect(inventory).toBeVisible();
    await expect(sourceRows).toHaveCount(rowCount);
    await expect(
      page.locator('#source-drilldown [data-embedded-source="true"]'),
    ).toBeVisible();
    await expectNoHorizontalPageOverflow(page);

    if (standaloneHref === null) {
      throw new Error(
        'The source inventory did not provide a standalone link.',
      );
    }
    await navigateToAppReadyState(page, standaloneHref);
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === standaloneHref && url.search === '' && url.hash === '',
    );
    await expect(page.locator('[data-embedded-source="false"]')).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Back to sources by network' }),
    ).toBeVisible();
  });

  test('keeps visible keyboard focus through responsive navigation and alert controls', async ({
    page,
  }) => {
    await navigateToAppReadyState(page);
    const navigationTrigger = page.getByRole('button', {
      name: 'Open navigation',
    });
    await navigationTrigger.focus();
    await page.keyboard.press('Enter');

    const navigation = page.getByRole('navigation', {
      name: 'Primary navigation',
    });
    await expect(navigation).toBeVisible();
    await expect(page.getByRole('link', { name: 'Overview' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(navigationTrigger).toBeFocused();
    await expectVisibleFocus(navigationTrigger);

    await navigateToAppReadyState(page, '/alerts');
    const rulesTab = page.getByRole('tab', { name: 'Rules' });
    await rulesTab.focus();
    await page.keyboard.press('ArrowRight');

    const channelsTab = page.getByRole('tab', { name: 'Delivery channels' });
    await expect(channelsTab).toBeFocused();
    await expect(channelsTab).toHaveAttribute('aria-selected', 'true');
    await expectVisibleFocus(channelsTab);
    await expect(
      page.getByRole('heading', { name: 'Delivery channels', exact: true }),
    ).toBeVisible();
    await expect(page.locator('form.add-channel-form')).toBeVisible();
    await expect(page.getByLabel('Channel ID')).toBeVisible();
    await expect(page.getByLabel('Kind')).toBeVisible();
    await expect(page.getByLabel('Target')).toBeVisible();

    await page.keyboard.press('ArrowRight');
    const historyTab = page.getByRole('tab', { name: 'Alert history' });
    await expect(historyTab).toBeFocused();
    await expect(historyTab).toHaveAttribute('aria-selected', 'true');
    await expect(
      page.getByRole('heading', { name: 'Alert history' }),
    ).toBeVisible();
    await expectNoHorizontalPageOverflow(page);
  });
});

/** @param {import('@playwright/test').Page} page */
async function firstMonitoredDomain(page) {
  const environment = readHarnessEnvironment();
  const response = await page.request.get('/api/v1/domains', {
    headers: { accept: 'application/json', ...environment.accessHeaders },
  });
  expect(response.ok()).toBe(true);

  /** @type {unknown} */
  const body = await response.json();
  if (
    !isRecord(body) ||
    !isRecord(body.data) ||
    !Array.isArray(body.data.domains)
  ) {
    throw new Error('The live domain inventory response is malformed.');
  }
  const first = body.data.domains[0];
  if (
    !isRecord(first) ||
    typeof first.domain !== 'string' ||
    first.domain === ''
  ) {
    throw new Error(
      'The live tenant has no monitored domain for screen proof.',
    );
  }
  return first.domain;
}

/** @param {import('@playwright/test').Page} page */
async function expectNoHorizontalPageOverflow(page) {
  expect(
    await page.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  ).toBe(true);
}

/** @param {import('@playwright/test').Locator} locator */
async function expectVisibleFocus(locator) {
  await expect(locator).toBeFocused();
  expect(
    await locator.evaluate((element) => {
      const style = globalThis.getComputedStyle(element);
      return (
        style.outlineStyle !== 'none' &&
        Number.parseFloat(style.outlineWidth) > 0
      );
    }),
  ).toBe(true);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
