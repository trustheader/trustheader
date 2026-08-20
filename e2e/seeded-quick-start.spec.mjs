import { expect, test } from '@playwright/test';

import { navigateToAppReadyState } from './app-ready.mjs';

test('the documented default seed makes the authenticated overview non-empty', async ({
  page,
}) => {
  const response = await navigateToAppReadyState(page);

  expect(response).not.toBeNull();
  expect(response?.ok()).toBe(true);

  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(
    page.getByRole('heading', {
      name: 'Start by adding a monitored domain',
    }),
  ).toHaveCount(0);

  const statistics = page.getByRole('region', {
    name: 'Overview statistics',
  });
  await expect(statisticValue(statistics, 'Domains monitored')).toHaveText('1');
  await expect(
    statisticValue(statistics, 'Messages observed (30d)'),
  ).toHaveText('42');
  await expect(
    statisticValue(statistics, 'Aligned pass rate (30d)'),
  ).toHaveText('100%');
  await expect(statisticValue(statistics, 'Sending sources (30d)')).toHaveText(
    '1',
  );

  await expect(
    page.getByRole('link', { name: /^example\.invalid/u }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: /^Assessment completed/u }),
  ).toBeVisible();
});

/**
 * @param {import('@playwright/test').Locator} statistics
 * @param {string} label
 */
function statisticValue(statistics, label) {
  return statistics
    .locator('.stat-card')
    .filter({ hasText: label })
    .locator('.stat-card-value');
}
