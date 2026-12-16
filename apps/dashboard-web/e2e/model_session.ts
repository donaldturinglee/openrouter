import type {Page} from '@playwright/test';

export async function mockModelSession(page: Page, role: 1 | 10 | 100) {
  await page.route('**/api/user/auth/refresh', (route) =>
    route.fulfill({
      json: {
        success: true,
        data: {
          access_token: 'test-session',
          access_expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: {id: 2, username: 'tester', role, status: 1},
          session: {sid: 'model-test'},
        },
      },
    }),
  );
}
