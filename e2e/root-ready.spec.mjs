import { expect, test } from '@playwright/test';

import { navigateToAppReadyState } from './app-ready.mjs';

test('authenticated application root reaches its browser-observed ready state', async ({
  page,
}) => {
  const response = await navigateToAppReadyState(page);

  expect(response).not.toBeNull();
  expect(response?.ok()).toBe(true);
});
