import {fireEvent, render, screen} from '@testing-library/react';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {describe, expect, it} from 'vitest';

import {buildRoutes} from '@/router';

describe('buildRoutes', () => {
  it('serves the default home and its navigation at the site root', async () => {
    const router = createMemoryRouter(buildRoutes(), {initialEntries: ['/']});

    const {container} = render(<RouterProvider router={router} />);

    // The page is fetched on the way to it, so its heading is waited for.
    expect(
      await screen.findByRole('heading', {name: 'OpenRouter', level: 1}),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: 'Search site'}));
    expect(
      screen.getByRole('listbox', {name: 'Quick navigation'}),
    ).toBeVisible();
    expect(container.querySelector('a[href^="/playground"]')).toBeNull();
  });
});
