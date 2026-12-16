import {expect, test} from '@playwright/test';
import {mockModelSession} from './model_session';

test.describe('Phase 10 Full-Console End-to-End Regression Suite', () => {
  test('renders model sparklines and detail SDK samples for administrators', async ({
    page,
  }) => {
    await page.route('**/api/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            system_name: 'OpenRouter',
            version: 'v1.0.0',
            server_address: 'https://gateway.openrouter.test',
          },
        }),
      });
    });

    await page.route('**/api/pricing', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: [
            {
              model_name: 'gpt-4o',
              vendor_id: -1001,
              quota_type: 0,
              input_price: 2.5,
              model_price: 0,
              owner_by: 'OpenAI',
              output_price: 10,
              supported_endpoint_types: ['openai'],
            },
            {
              model_name: 'gpt-6-luna',
              vendor_id: -1001,
              quota_type: 0,
              owner_by: 'OpenAI',
              billing_mode: 'tiered_expr',
              supported_endpoint_types: ['openai', 'openai-decisions'],
            },
          ],
          vendors: [{id: -1001, name: 'OpenAI'}],
          supported_endpoint: {
            openai: {path: '/v1/chat/completions', method: 'POST'},
            'openai-decisions': {path: '/v1/decisions', method: 'POST'},
          },
          sparklines: {
            'gpt-4o': {
              model_name: 'gpt-4o',
              bucket_timestamps: [1750000000, 1750003600],
              ttft_ms: [110, 95],
              tps: [75.2, 81.4],
              latency_ms: [400, 380],
              availability_pct: [99.9, 100],
              success_rate_pct: [99.9, 100],
            },
          },
        }),
      });
    });

    await page.route('**/api/perf-metrics**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            buckets: [],
            sparklines: {
              'gpt-4o': {
                model_name: 'gpt-4o',
                bucket_timestamps: [1750000000, 1750003600],
                ttft_ms: [110, 95],
                tps: [75.2, 81.4],
                latency_ms: [400, 380],
                availability_pct: [99.9, 100],
                success_rate_pct: [99.9, 100],
              },
            },
          },
        }),
      });
    });

    await mockModelSession(page, 10);
    await page.goto('/models?view=available');
    await expect(page.getByTestId('pricing-card-gpt-4o')).toBeVisible();
    await expect(page.getByTestId('sparkline-gpt-4o')).toBeVisible();

    await page.getByTestId('pricing-card-gpt-4o').getByRole('link').click();
    await expect(page).toHaveURL('/models/detail/gpt-4o');
    await expect(page.getByTestId('pricing-model-detail-page')).toBeVisible();
    await expect(page.getByTestId('model-detail-code-sample')).toContainText(
      'https://gateway.openrouter.test/v1/chat/completions',
    );

    await expect(page.getByRole('button', {name: '/v1/decisions'})).toHaveCount(
      0,
    );
    await page.goto('/pricing/gpt-6-luna');
    await expect(page).toHaveURL('/models/detail/gpt-6-luna');
    await expect(
      page.getByText('No performance samples for this model yet.'),
    ).toBeVisible();
    await expect(
      page.getByRole('link', {name: 'Manage model'}),
    ).toHaveAttribute('href', '/models?q=gpt-6-luna');
    await page.getByRole('button', {name: '/v1/decisions'}).click();
    const sample = page.getByTestId('model-detail-code-sample');
    await expect(sample).toContainText(
      'https://gateway.openrouter.test/v1/decisions',
    );
    await expect(sample).toContainText('"questions"');
    for (const name of ['Python', 'TypeScript']) {
      await page.getByRole('button', {name, exact: true}).click();
      await expect(sample).toContainText('client.decisions.create');
      await expect(sample).toContainText('result.answers');
    }
    await page.getByRole('button', {name: '/v1/chat/completions'}).click();
    await expect(sample).toContainText('client.chat.completions.create');

    await page.getByRole('link', {name: /Back to available models/}).click();
    await expect(page).toHaveURL('/models?view=available');
  });
});
