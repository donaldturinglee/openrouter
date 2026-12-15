import {expect, test} from '@playwright/test';

for (const verifyEmail of [false, true]) {
  test(`registration carries the login email and redirect (verification ${verifyEmail ? 'on' : 'off'})`, async ({
    page,
  }) => {
    await page.route('**/api/status', (route) =>
      route.fulfill({
        json: {
          success: true,
          data: {
            register_enabled: true,
            password_register_enabled: true,
            password_login_enabled: true,
            email_verification: verifyEmail,
          },
        },
      }),
    );
    await page.route('**/api/user/auth/refresh', (route) =>
      route.fulfill({
        status: 401,
        json: {success: false, code: 'AUTH_UNAUTHORIZED'},
      }),
    );
    await page.route('**/api/user/register', (route) =>
      route.fulfill({json: {success: true}}),
    );

    const email = 'alice@openrouter.test';
    const emailInput = page.locator('input[type="email"]');
    await page.goto('/signin?redirect=%2Fkeys');
    await emailInput.fill(email);
    await page.locator('a[href^="/sign-up"]').click();
    await expect(page.getByTestId('signup-submit')).toBeVisible();
    await expect(emailInput).toHaveValue(email);
    await emailInput.clear();
    await page.getByTestId('signup-submit').click();
    await expect(emailInput).toHaveAttribute('aria-invalid', 'true');
    await emailInput.fill(email);
    await page.locator('input[autocomplete="nickname"]').fill('alice');
    const passwords = page.locator('input[autocomplete="new-password"]');
    await passwords.first().fill('RegisterPass123!');
    await passwords.last().fill('RegisterPass123!');
    const code = page.locator('input[autocomplete="one-time-code"]');
    await expect(code).toHaveCount(verifyEmail ? 1 : 0);
    if (verifyEmail) await code.fill('123456');

    const registration = page.waitForRequest('**/api/user/register');
    await page.getByTestId('signup-submit').click();
    const payload = (await registration).postDataJSON();
    expect(payload).toMatchObject({username: 'alice', email});
    expect(payload.verification_code).toBe(verifyEmail ? '123456' : undefined);
    await expect(page).toHaveURL('/signin?redirect=%2Fkeys');
    await expect(emailInput).toHaveValue(email);
  });
}
