import {expect, test} from '@playwright/test';
import {mockModelSession} from './model_session';

test('search, compare, pin and filter models from the local catalog', async ({
  page,
}) => {
  const external: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'openrouter.ai')
      external.push(request.url());
  });
  const models = ['text', 'image'].map((kind) => ({
    model_name: `demo-${kind}`,
    owner_by: 'Example',
    quota_type: 0,
    model_price: 0,
    input_price: 2,
    output_price: 4,
    supported_endpoint_types:
      kind === 'text' ? ['openai'] : ['image-generation'],
  }));
  await page.route('**/api/pricing', (route) =>
    route.fulfill({
      json: {success: true, data: models, vendors: [], supported_endpoint: {}},
    }),
  );
  await mockModelSession(page, 10);
  await page.goto('/models?view=available');
  await expect(page.locator('.dir-card')).toHaveCount(2);
  await expect(
    page.getByRole('link', {name: 'Available models'}),
  ).toHaveAttribute('aria-current', 'page');
  const compare = page.getByRole('button', {name: 'Compare', exact: true});
  const pin = page.getByRole('button', {name: 'Pinned demo-text'});
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    await expect(compare).toHaveCSS('height', '32px');
    await expect(compare).toHaveCSS('border-radius', '6px');
    for (const button of [
      pin,
      page.getByRole('button', {name: 'Copy demo-text'}),
    ]) {
      await expect(button).toHaveCSS('width', '32px');
      await expect(button).toHaveCSS('height', '32px');
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({width: 1440, height: 900});
  await compare.click();
  await expect(
    page.getByRole('dialog').getByRole('heading', {level: 3}),
  ).toHaveCount(2);
  await page.keyboard.press('Escape');
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', {name: 'Pinned', exact: true}).click();
  await expect(page.locator('.dir-card')).toHaveCount(1);
  await page.getByRole('button', {name: 'Pinned', exact: true}).click();
  await page.getByRole('button', {name: 'Image 1'}).click();
  await expect(page.getByTestId('pricing-card-demo-text')).toHaveCount(0);
  await page.getByRole('button', {name: 'Table', exact: true}).click();
  await expect(page.locator('.dir-table .dir-card')).toHaveCount(1);
  await expect(page.locator('.dir-table a')).toHaveAttribute(
    'href',
    '/models/detail/demo-image',
  );
  await page.getByLabel('Search models').fill('unknown');
  await expect(
    page.getByText('No models match your current filters.'),
  ).toBeVisible();
  expect(external).toEqual([]);
});

test('empty and failed local requests never fall back to another catalog', async ({
  page,
}) => {
  const external: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'openrouter.ai')
      external.push(request.url());
  });
  await page.route('**/api/pricing', (route) =>
    route.fulfill({
      json: {success: true, data: [], vendors: [], supported_endpoint: {}},
    }),
  );
  await mockModelSession(page, 10);
  await page.goto('/pricing');
  await expect(page).toHaveURL('/models?view=available');
  await expect(page.getByText('No active models on this site.')).toBeVisible();
  await expect(page.getByLabel('Data source')).toHaveCount(0);
  await page.route('**/api/pricing', (route) =>
    route.fulfill({json: {success: false, data: []}}),
  );
  await page.goto('/models?view=available');
  await expect(
    page.locator('.dir-notice').getByRole('button', {name: 'Retry'}),
  ).toBeVisible();
  expect(external).toEqual([]);
});

test('public and ordinary user sessions cannot load model management or its aliases', async ({
  page,
}) => {
  const requests: string[] = [];
  page.on('request', (request) => {
    if (
      /^\/api\/(?:pricing|models|vendors|perf-metrics|rankings)\b/.test(
        new URL(request.url()).pathname,
      )
    )
      requests.push(request.url());
  });
  await page.route('**/api/user/auth/refresh', (route) =>
    route.fulfill({
      status: 401,
      json: {success: false, code: 'AUTH_UNAUTHORIZED'},
    }),
  );
  await page.goto('/pricing');
  await expect(page.getByTestId('signin-card')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('redirect')).toBe(
    '/models?view=available',
  );
  await page.goto('/models');
  await expect(page.getByTestId('signin-card')).toBeVisible();
  await page.goto('/rankings');
  await expect(page.getByTestId('not-found')).toBeVisible();

  await mockModelSession(page, 1);
  for (const path of [
    '/models',
    '/models?view=available',
    '/models/vendors',
    '/models/metadata',
    '/models/detail/demo-text',
    '/pricing',
    '/pricing/demo-text',
  ]) {
    await page.goto(path);
    await expect(page).toHaveURL('/403');
  }
  await page.goto('/keys');
  await expect(page.locator('a[href="/overview"]').first()).toBeVisible();
  await expect(
    page.locator(
      'a[href^="/models"], a[href^="/pricing"], a[href^="/rankings"]',
    ),
  ).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('model cards pair cache write durations and prices with their context ranges across screen sizes', async ({
  page,
}) => {
  await mockModelSession(page, 10);
  await page.route('**/api/models/?*', (route) =>
    route.fulfill({
      json: {
        success: true,
        data: {
          total: 2,
          items: [
            {
              id: 1,
              model_name: 'demo-a',
              name_rule: 0,
              square_state: 'visible',
              tags: 'Chat,Tools',
              description: 'Model A',
              vendor_id: 1,
              icon: '',
              status: 1,
              supported_endpoints: ['openai'],
              sync_official: 1,
              has_metadata: true,
              configured_channel_count: 0,
              token_pricing: {
                kind: 'tokens',
                cache_write_mode: 'claude_ttl',
                rates: {
                  input: 3,
                  output: 15,
                  cached_input: 0.3,
                  write: 3.75,
                  extended_write: 6,
                },
              },
            },
            {
              id: 2,
              model_name: 'demo-b',
              name_rule: 0,
              square_state: 'hidden',
              description: 'Model B',
              has_metadata: true,
              configured_channel_count: 0,
              token_pricing: {
                kind: 'tokens',
                cache_write_mode: 'openai_ttl',
                rates: {
                  input: 0.1,
                  output: 0.5,
                  cached_input: 0,
                  write: 0.125,
                  extended_write: 0.25,
                },
                long_context: {
                  above: 272000,
                  rates: {
                    input: 0.2,
                    output: 0.75,
                    cached_input: 0.02,
                    write: 0.25,
                    extended_write: 0.5,
                  },
                },
              },
            },
          ],
        },
      },
    }),
  );
  await page.route('**/api/vendors/**', (route) =>
    route.fulfill({json: {success: true, data: {items: []}}}),
  );
  await page.route('**/api/prefill_group', (route) =>
    route.fulfill({json: {success: true, data: []}}),
  );
  await page.goto('/models');
  const manager = page.getByRole('region', {name: 'Model Management'});
  const flat = manager.getByRole('article', {name: 'demo-a'});
  const tiered = manager.getByRole('article', {name: 'demo-b'});
  await expect(manager.getByRole('article')).toHaveCount(2);
  await expect(flat.getByRole('link')).toHaveAttribute(
    'href',
    '/models/detail/demo-a',
  );
  await expect(tiered.getByRole('link')).toHaveCount(0);
  await expect(
    flat.getByRole('button', {name: 'Delete', exact: true}),
  ).toHaveAttribute('data-variant', 'danger');
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    const cards = await manager.getByRole('article').evaluateAll((items) =>
      items.map((item) => {
        const rect = item.getBoundingClientRect();
        const prices = item.querySelector('table')!;
        return {
          x: rect.x,
          y: rect.y,
          priceTop: prices.getBoundingClientRect().y,
          overflow: item.scrollWidth - item.clientWidth,
        };
      }),
    );
    expect(cards.every((card) => card.overflow === 0)).toBe(true);
    if (width === 1440) {
      expect(cards[0].y).toBe(cards[1].y);
      expect(cards[0].priceTop).toBe(cards[1].priceTop);
      expect(cards[0].x).toBeLessThan(cards[1].x);
    } else {
      expect(cards[0].x).toBe(cards[1].x);
      expect(cards[0].y).toBeLessThan(cards[1].y);
    }
    await expect(flat.getByRole('row', {name: /5m write/})).toContainText(
      '$3.75',
    );
    await expect(flat.getByRole('row', {name: /1h write/})).toContainText(
      '$6.00',
    );
    for (const card of [flat, tiered]) {
      await expect(
        card.getByRole('row', {name: 'Pricing Per 1M tokens', exact: true}),
      ).toBeVisible();
    }
    await expect(flat.getByText('Flat rate')).toHaveCount(0);
    await expect(
      tiered.getByRole('columnheader', {name: /Short context/}),
    ).toContainText('≤ 272,000');
    await expect(
      tiered.getByRole('columnheader', {name: /Long context/}),
    ).toContainText('> 272,000');
    for (const [metric, short, long] of [
      ['Input', '$0.10', '$0.20'],
      ['Output', '$0.50', '$0.75'],
      ['Cached input', '$0.00', '$0.02'],
      ['Standard write', '$0.125', '$0.25'],
      ['12h write', '$0.25', '$0.50'],
    ]) {
      await expect(
        tiered
          .getByRole('row')
          .filter({
            has: page.getByRole('rowheader', {name: metric, exact: true}),
          })
          .getByRole('cell'),
      ).toHaveText([short, long]);
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBe(0);
  }
  await flat.getByRole('checkbox').check();
  const selectPage = manager.getByRole('checkbox', {name: 'Select page'});
  await expect(selectPage).toHaveJSProperty('indeterminate', true);
  await selectPage.click();
  await expect(tiered.getByRole('checkbox')).toBeChecked();
  await expect(
    manager.getByRole('button', {name: 'Delete Selected'}),
  ).toBeVisible();
  await manager.getByRole('button', {name: 'Clear selection'}).click();
  await expect(flat.getByRole('checkbox')).not.toBeChecked();
  await expect(tiered.getByRole('checkbox')).not.toBeChecked();
  await flat.getByRole('button', {name: 'Edit', exact: true}).click();
  await expect(page.getByRole('dialog')).toContainText('Edit Model');
  await expect(page.getByPlaceholder('gpt-4o')).toHaveValue('demo-a');
});

test('model sync and catalog visibility are independent switches that persist when editing', async ({
  page,
}) => {
  await mockModelSession(page, 10);
  let saved: Record<string, unknown> | undefined;
  await page.route('**/api/models/**', (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      saved = {
        ...req.postDataJSON(),
        id: 1,
        has_metadata: true,
        configured_channel_count: 1,
      };
      return route.fulfill({json: {success: true, data: saved}});
    }
    const items = saved ? [saved] : [];
    return route.fulfill({
      json: {success: true, data: {items, total: items.length}},
    });
  });
  await page.route('**/api/vendors/**', (route) =>
    route.fulfill({json: {success: true, data: {items: []}}}),
  );
  await page.route('**/api/prefill_group', (route) =>
    route.fulfill({json: {success: true, data: []}}),
  );

  await page.goto('/models');
  await page.getByRole('button', {name: 'Add Model', exact: true}).click();
  const dialog = page.getByRole('dialog');
  const syncLabel = 'Allow Official Upstream Sync Overwrites';
  const sync = dialog.getByRole('switch', {name: syncLabel});
  const visible = dialog.getByRole('switch', {
    name: 'Show in available models',
  });
  const save = dialog.getByRole('button', {name: 'Save', exact: true});
  await expect(sync).toBeChecked();
  await expect(visible).toBeChecked();
  await dialog.getByPlaceholder('gpt-4o').fill('demo-model');
  await dialog.getByText(syncLabel, {exact: true}).click();
  await expect(sync).not.toBeChecked();
  await expect(visible).toBeChecked();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saved).toMatchObject({sync_official: 0, status: 1});

  await page
    .getByRole('article', {name: 'demo-model'})
    .getByRole('button', {name: 'Edit', exact: true})
    .click();
  await expect(sync).not.toBeChecked();
  await expect(visible).toBeChecked();
  await sync.press('Space');
  await visible.press('Space');
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saved).toMatchObject({sync_official: 1, status: 2});
});
