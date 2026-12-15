import {expect, test} from '@playwright/test';

test.describe('Home, Sign-In, 404, and Loading', () => {
  test('is what the site root serves', async ({page}) => {
    await page.goto('/');

    await expect(
      page.getByRole('heading', {name: 'OpenRouter', level: 1}),
    ).toBeVisible();
  });

  test('renders editorial two-step Sign-In card, 404 compass screen, and hourglass shimmer loading screen', async ({
    page,
  }) => {
    await page.route('**/api/user/auth/refresh', (route) =>
      route.fulfill({
        status: 401,
        json: {success: false, code: 'AUTH_UNAUTHORIZED'},
      }),
    );
    await page.goto('/signin');
    await expect(page.getByTestId('signin-card')).toBeVisible();
    const email = page.getByLabel(/^(Email|邮箱)$/i);
    await expect(email).toHaveAttribute('type', 'email');
    await email.fill('architect');
    await page.getByTestId('signin-continue').click();
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('signin-submit')).toHaveCount(0);
    await email.fill('architect@openrouter.test');
    await page.getByTestId('signin-continue').click();
    await expect(page.getByText('architect@openrouter.test')).toBeVisible();
    await expect(page.getByTestId('signin-submit')).toBeVisible();

    await page.goto('/404');
    await expect(page.getByTestId('not-found')).toBeVisible();
    await expect(page.getByTestId('not-found-pictogram')).toBeVisible();

    await page.goto('/loading');
    await expect(page.getByTestId('app-loading-screen')).toBeVisible();
    await expect(page.getByTestId('loading-pictogram')).toBeVisible();
  });

  test('renders language and theme switchers inside footer and opens unoccluded dropdown overlays', async ({
    page,
  }) => {
    await page.goto('/');

    const header = page.locator('header').first();
    const footer = page.locator('footer').first();

    // Header offers Models (/pricing), Rankings (/rankings), and Docs links
    await expect(
      header.getByRole('link', {name: /^(Models|模型)$/}),
    ).toHaveAttribute('href', '/pricing');
    await expect(
      header.getByRole('link', {name: /^(Rankings|排行榜)$/}),
    ).toHaveAttribute('href', '/rankings');
    await expect(
      header.getByRole('link', {name: /^(Docs|文档)$/}),
    ).toBeVisible();

    // Language & theme switchers live in the footer rather than the header
    await expect(
      header.getByRole('button', {name: /Change language|切换语言/i}),
    ).toHaveCount(0);
    await expect(
      header.getByRole('button', {name: /Toggle theme|切换主题/i}),
    ).toHaveCount(0);

    // Open language menu in footer and verify only zh-CN ('简体中文') and en-US ('English') are offered, unoccluded
    const footerLangBtn = footer.getByRole('button', {
      name: /Change language|切换语言/i,
    });
    await footerLangBtn.scrollIntoViewIfNeeded();
    await footerLangBtn.click();
    const langItems = page.getByRole('menuitemradio');
    await expect(langItems).toHaveCount(2);
    const firstLangItem = page.getByRole('menuitemradio', {name: '简体中文'});
    await expect(firstLangItem).toBeVisible();
    await expect(
      page.getByRole('menuitemradio', {name: 'English'}),
    ).toBeVisible();
    const langUnoccluded = await firstLangItem.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + 6,
      );
      return Boolean(hit && (el === hit || el.contains(hit)));
    });
    expect(langUnoccluded).toBe(true);
    await firstLangItem.click();

    // Open theme menu in footer and verify topmost option ('Light' / '浅色') is directly clickable & unoccluded
    const footerThemeBtn = footer.getByRole('button', {
      name: /Toggle theme|切换主题/i,
    });
    await footerThemeBtn.scrollIntoViewIfNeeded();
    await footerThemeBtn.click();
    const firstThemeItem = page
      .getByRole('menuitemradio', {name: /Light|浅色/i})
      .first();
    await expect(firstThemeItem).toBeVisible();
    const themeUnoccluded = await firstThemeItem.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + 6,
      );
      return Boolean(hit && (el === hit || el.contains(hit)));
    });
    expect(themeUnoccluded).toBe(true);
  });

  test('keeps Chinese on direct auth visits and passes the locale to password recovery', async ({
    page,
  }) => {
    await page.route('**/api/status', (route) =>
      route.fulfill({
        json: {success: true, data: {password_login_enabled: true}},
      }),
    );
    await page.route('**/api/reset_password*', (route) =>
      route.fulfill({json: {success: true}}),
    );
    await page.goto('/');
    await page
      .getByRole('button', {name: /Change language|切换语言/})
      .first()
      .click();
    await page.getByRole('menuitemradio', {name: '简体中文'}).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');

    await page.goto('/signin');
    await expect(page.getByTestId('signin-card')).toBeVisible();
    await expect(page.getByText('创建新账户')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await page.goto('/forgot-password');
    await expect(
      page.getByText('请输入绑定的邮箱地址以接收密码重置链接'),
    ).toBeVisible();
    await page.locator('input[type=email]').fill('test@example.com');
    const request = page.waitForRequest('**/api/reset_password*');
    await page.getByRole('button', {name: '发送重置链接'}).click();
    expect(await (await request).headerValue('accept-language')).toBe('zh-CN');
  });

  test('renders OpenRouter-style split hero, featured models routing, 3-step SDK quickstart, and leaderboard filters', async ({
    page,
  }) => {
    await page.goto('/');

    await expect(page.getByTestId('hero-routed-model')).toHaveText(
      'Claude Sonnet 4.5',
    );
    await expect(page.getByTestId('featured-model-gpt-5')).toBeVisible();
    await page.getByTestId('featured-model-gpt-5').click();

    await expect(page.getByTestId('hero-routed-model')).toHaveText('GPT-5');
    await expect(page.getByTestId('home-quickstart-code')).toContainText(
      "model: 'gpt-5'",
    );

    await page.locator('#openrouter-hero-prompt').fill('Summarize an article');
    await page.getByRole('button', {name: /View code|查看代码/}).click();
    await expect(page.locator('#sdk-example')).toBeInViewport();
    await expect(page.getByTestId('home-quickstart-code')).toContainText(
      'Summarize an article',
    );
    await expect(page).toHaveURL('/');

    await page.getByRole('tab', {name: /Deep Reasoning|深度推理/i}).click();
    await expect(page.getByText('DeepSeek R1')).toBeVisible();
  });
});
