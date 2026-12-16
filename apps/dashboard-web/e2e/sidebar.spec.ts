import {expect, test} from '@playwright/test';
import {mockModelSession} from './model_session';

test.beforeEach(async ({page}) => {
  await mockModelSession(page, 10);
  await page.route('**/api/status', (route) =>
    route.fulfill({json: {success: true, data: {version: '1.2.3'}}}),
  );
  await page.route('**/api/pricing', (route) =>
    route.fulfill({json: {success: true, data: [], vendors: []}}),
  );
  await page.route('**/api/user/self', (route) =>
    route.fulfill({
      json: {
        success: true,
        data: {id: 2, username: 'tester', role: 10, status: 1},
      },
    }),
  );
  await page.setViewportSize({width: 1280, height: 650});
  await page.goto('/models?view=available');
});

test('opens the account menu in the expanded and collapsed sidebar', async ({
  page,
}) => {
  const sidebar = page.locator('aside[data-sidebar="true"]');
  const account = sidebar.getByRole('button', {
    name: 'Account menu for tester',
  });
  await expect(account).toBeInViewport();
  await expect(account).toHaveText(/tester/);
  const directLinks = sidebar.locator(
    'a[href="/profile"], a[href="/security"]',
  );
  await expect(directLinks).toHaveCount(0);
  await expect(sidebar.getByRole('heading', {name: 'Profile'})).toHaveCount(0);
  await expect(page.locator('header')).toContainText('v1.2.3');
  await expect(sidebar).not.toContainText('v1.2.3');
  await expect(page.locator('header')).not.toContainText('tester');
  await expect(page.locator('header')).not.toContainText('Sign out');

  await account.click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Profile',
    'Security',
    'Sign out',
  ]);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(account).toBeFocused();

  const collapse = sidebar.getByRole('button', {name: 'Collapse sidebar'});
  const expand = sidebar.getByRole('button', {name: 'Expand sidebar'});
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await expect(collapse).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await collapse.click();
  await page.mouse.move(600, 400);
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(expand).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(directLinks).toHaveCount(0);
  await expect(account).toBeInViewport();
  await expect(account).not.toHaveText(/tester/);
  await account.press('Enter');
  await menu.getByRole('menuitem', {name: 'Profile'}).click();
  await expect(page).toHaveURL(/\/profile$/);
  await expect(menu).toBeHidden();
});

test('choosing security from the mobile account menu closes the drawer', async ({
  page,
}) => {
  await page.route('**/api/user/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/self') || path.includes('/auth/'))
      return route.fallback();
    const list = path.endsWith('/sessions') || path.endsWith('/access_tokens');
    return route.fulfill({json: {success: true, data: list ? [] : {}}});
  });
  await page.setViewportSize({width: 320, height: 600});
  await expect(page.locator('header').getByText('v1.2.3')).toBeInViewport();
  await page.getByRole('button', {name: 'Change language'}).click();
  await page.getByRole('menuitemradio', {name: '简体中文'}).click();
  await page.getByRole('button', {name: '切换导航菜单'}).click();
  const drawer = page.getByRole('dialog');
  const account = drawer.getByRole('button', {name: 'tester 的账号菜单'});
  await expect(account).toBeInViewport();
  await expect(
    drawer.locator('a[href="/profile"], a[href="/security"]'),
  ).toHaveCount(0);
  await expect(drawer).not.toContainText('v1.2.3');
  await account.click();
  await page.getByRole('menuitem', {name: '安全', exact: true}).click();
  await expect(page).toHaveURL(/\/security$/);
  await expect(
    page.getByRole('heading', {level: 1, name: '安全', exact: true}),
  ).toBeVisible();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('menu')).toBeHidden();
});

test('the header switches language and theme and the account menu signs out', async ({
  page,
}) => {
  const header = page.locator('header').first();
  await expect(page.locator('main + footer')).toHaveCount(0);
  await header.getByRole('button', {name: 'Change language'}).click();
  await page.getByRole('menuitemradio', {name: '简体中文'}).click();
  await header.getByRole('button', {name: '切换主题'}).click();
  await page.getByRole('menuitemradio', {name: '深色'}).click();
  await expect(page.locator('html')).toHaveClass(/dark/);

  await page.route('**/api/user/auth/refresh', (route) =>
    route.fulfill({status: 401, json: {success: false}}),
  );
  await page.route('**/api/user/auth/logout', (route) =>
    route.fulfill({json: {success: true}}),
  );
  await page.getByRole('button', {name: 'tester 的账号菜单'}).click();
  const logout = page.waitForRequest('**/api/user/auth/logout');
  await page.getByRole('menuitem', {name: '退出登录'}).click();
  expect((await logout).method()).toBe('POST');
  await expect(page).toHaveURL(/\/signin$/);
});
