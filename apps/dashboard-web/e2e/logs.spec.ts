import {expect, test, type Page} from '@playwright/test';
import {mockModelSession} from './model_session';

async function mockLogs(page: Page, role: 1 | 100) {
  await mockModelSession(page, role);
  const requests = new Set<string>();
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/user/auth/refresh') return route.fallback();
    const fixtures: Record<string, unknown> = {
      '/api/status': {version: '1.2.3'},
      '/api/user/self': {id: 2, username: 'tester', role, status: 1},
      '/api/option/': [],
      '/api/option/model_pricing': {entries: [], options: {}},
    };
    if (/^\/api\/(log|audit|task|mj)(\/|$)/.test(path)) requests.add(path);
    const data = fixtures[path] ?? {
      items: [],
      total: 0,
      page: 1,
      page_size: 20,
    };
    return route.fulfill({json: {success: true, data}});
  });
  return requests;
}

test('system monitoring opens one log viewer with addressable tabs', async ({
  page,
}) => {
  const requests = await mockLogs(page, 100);
  await page.goto('/system-settings');
  const settings = page.getByRole('list', {name: 'System Settings'});
  const monitoring = settings.getByRole('button', {name: 'System Monitoring'});
  const logs = settings.getByRole('link', {name: 'Logs', exact: true});
  await expect(logs).toBeVisible();
  await monitoring.click();
  await expect(logs).toBeHidden();
  await monitoring.click();
  await expect(logs).toHaveAttribute('href', '/usage-logs');
  await page
    .getByTestId('settings-category-monitoring')
    .getByRole('link', {name: 'Logs'})
    .click();
  await expect(page).toHaveURL(/\/usage-logs\/common$/);
  const tabs = page.getByRole('tablist', {name: 'Logs'});
  await expect(tabs.getByRole('tab')).toHaveText([
    'Usage Logs',
    'Audit Logs',
    'Task Logs',
    'Drawing Logs',
  ]);
  await expect(page.getByRole('tab', {selected: true})).toHaveText(
    'Usage Logs',
  );
  await expect(page.getByText('No usage logs found')).toBeVisible();
  expect(requests).toEqual(new Set(['/api/log', '/api/log/stat']));
  const model = page.getByRole('textbox', {name: 'Filter by Model'});
  const mask = page.getByRole('switch', {name: 'Mask Sensitive'});
  await page.getByText('Mask Sensitive', {exact: true}).click();
  await expect(mask).toBeChecked();
  await model.fill('demo');
  await expect(page).toHaveURL(/model_name=demo/);
  await tabs.getByRole('tab', {name: 'Audit Logs'}).click();
  await expect(page).toHaveURL(/\/usage-logs\/audit$/);
  await expect(page.getByText('No audit records found')).toBeVisible();
  expect(requests.has('/api/audit')).toBe(true);
  await page.getByLabel('Category', {exact: true}).selectOption('login');
  await tabs.getByRole('tab', {name: 'Audit Logs'}).press('ArrowRight');
  await expect(page.getByTestId('task-logs-page')).toBeVisible();
  await tabs.getByRole('tab', {name: 'Drawing Logs'}).click();
  await expect(page.getByTestId('drawing-logs-page')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/usage-logs\/task$/);
  await expect(page.getByRole('tab', {selected: true})).toHaveText('Task Logs');
  await tabs.getByRole('tab', {name: 'Usage Logs'}).click();
  await expect(model).toHaveValue('demo');
  await expect(mask).toBeChecked();
  await tabs.getByRole('tab', {name: 'Audit Logs'}).click();
  await expect(page.getByLabel('Category', {exact: true})).toHaveValue('login');
});

test('ordinary users have one console entry and only query their own records', async ({
  page,
}) => {
  const requests = await mockLogs(page, 1);
  await page.goto('/usage-logs/audit');
  const sidebar = page.locator('aside[data-sidebar]');
  await expect(sidebar.getByRole('link', {name: /Logs/})).toHaveText('Logs');
  await expect(sidebar.getByText('System Settings')).toHaveCount(0);
  await expect(page.getByText('No audit records found')).toBeVisible();
  await expect(page.getByRole('combobox', {name: 'Audit scope'})).toHaveCount(
    0,
  );
  await sidebar.getByRole('link', {name: 'Logs'}).click();
  await expect(page.getByText('No usage logs found')).toBeVisible();
  await page.setViewportSize({width: 375, height: 730});
  await page.getByRole('tab', {name: 'Task Logs'}).click();
  await expect(page.getByText('No async task logs found.')).toBeVisible();
  await page.getByRole('tab', {name: 'Drawing Logs'}).click();
  await expect(
    page.getByText('No Midjourney drawing logs found.'),
  ).toBeVisible();
  await expect(page.getByRole('group', {name: 'Log scope'})).toHaveCount(0);
  expect(requests).toEqual(
    new Set([
      '/api/audit/self',
      '/api/log/self',
      '/api/log/self/stat',
      '/api/task/self',
      '/api/mj/self',
    ]),
  );
});
