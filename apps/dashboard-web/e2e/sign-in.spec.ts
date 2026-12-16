import {expect, test} from '@playwright/test';

test('public pages only offer sign-in even with stale server settings', async ({
  page,
}) => {
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        success: true,
        data: {register_enabled: true, password_register_enabled: true},
      },
    }),
  );
  await page.route('**/api/user/login*', (route) =>
    route.fulfill({
      status: 401,
      json: {success: false, message: 'Invalid credentials'},
    }),
  );
  const registrationLinks = page.locator(
    'a[href^="/sign-up"], a[href^="/register"]',
  );
  await page.goto('/?aff=sample');
  await expect(
    page.getByRole('heading', {name: 'OpenRouter', level: 1}),
  ).toBeVisible();
  await expect(registrationLinks).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('aff'))).toBeNull();
  await page.goto('/signin');
  await expect(page.getByTestId('signin-card')).toBeVisible();
  await expect(registrationLinks).toHaveCount(0);
  await page.getByLabel(/^(Email|邮箱)$/i).fill('account@example.com');
  await page.getByTestId('signin-continue').click();
  await expect(page.getByTestId('signin-submit')).toBeVisible();
  await expect(registrationLinks).toHaveCount(0);
  await page.locator('input[type=password]').fill('invalid-password');
  await page.getByTestId('signin-submit').click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(registrationLinks).toHaveCount(0);
  await expect(page.locator('a[href="/forgot-password"]')).toBeVisible();
});

test('sign-in and password recovery share the same primary action size', async ({
  page,
}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.goto('/signin');
  const signIn = page.getByTestId('signin-continue');
  await expect(signIn).toHaveCSS('height', '40px');
  await expect(signIn).toHaveCSS('border-radius', '10px');
  const width = await signIn.evaluate(
    (button) => button.getBoundingClientRect().width,
  );
  for (const path of [
    '/forgot-password',
    '/user/reset?email=sample%40example.com&token=sample',
  ]) {
    await page.goto(path);
    const action = page.locator('main button').last();
    await expect(action).toHaveCSS('height', '40px');
    await expect(action).toHaveCSS('border-radius', '10px');
    expect(
      await action.evaluate((button) => button.getBoundingClientRect().width),
    ).toEqual(width);
  }
});

test('old registration URLs show the not-found page', async ({page}) => {
  for (const path of ['/register', '/sign-up?aff=sample']) {
    await page.goto(path);
    await expect(page.getByTestId('not-found')).toBeVisible();
  }
});
