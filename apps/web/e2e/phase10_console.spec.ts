import {expect, test} from '@playwright/test';

test.describe('Phase 10 Full-Console End-to-End Regression Suite', () => {
  test('renders public Model Square sparklines, Model Rankings, and pricing detail SDK samples', async ({
    page,
  }) => {
    await page.route('**/api/setup**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {status: true, root_init: true},
        }),
      });
    });

    await page.route('**/api/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            setup: true,
            system_name: 'openrouter',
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
              model_ratio: 1.25,
              model_price: 0,
              owner_by: 'OpenAI',
              completion_ratio: 4,
              enable_groups: ['default'],
              supported_endpoint_types: ['openai'],
            },
          ],
          vendors: [{id: -1001, name: 'OpenAI'}],
          group_ratio: {default: 1},
          usable_group: {default: 'Default'},
          supported_endpoint: {
            openai: {path: '/v1/chat/completions', method: 'POST'},
          },
          auto_groups: [],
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

    await page.route('**/api/rankings**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            period_hours: 168,
            total_requests: 1200,
            total_tokens: 480000,
            items: [
              {
                rank: 1,
                model_name: 'gpt-4o',
                request_count: 1200,
                token_used: 480000,
                quota_used: 2500000,
                share_pct: 100,
              },
            ],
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

    await page.goto('/pricing');
    await expect(page.getByTestId('pricing-card-gpt-4o')).toBeVisible();
    await expect(page.getByTestId('sparkline-gpt-4o')).toBeVisible();

    await page.goto('/pricing/gpt-4o');
    await expect(page.getByTestId('pricing-model-detail-page')).toBeVisible();
    await expect(page.getByTestId('model-detail-code-sample')).toContainText(
      'https://gateway.openrouter.test/v1/chat/completions',
    );

    await page.goto('/rankings');
    await expect(page.getByTestId('model-rankings-page')).toBeVisible();
    await expect(page.getByText('gpt-4o')).toBeVisible();
  });
});
