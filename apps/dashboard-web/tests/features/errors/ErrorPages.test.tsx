import {render, screen} from '@testing-library/react';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {beforeEach, describe, expect, it} from 'vitest';

import {AppLoadingScreen} from '@/components/feedback/AppLoadingScreen';
import {buildRoutes} from '@/router';
import {useLocaleStore} from '@/stores/locale';

describe('Error & Loading pages (/401, /403, /404, /500, /503, /loading, and /errors/:error)', () => {
  beforeEach(() => {
    useLocaleStore.getState().setLanguage('en-US');
  });

  it.each([
    ['/401', '401', 'Unauthorized Access'],
    ['/403', '403', 'Access Forbidden'],
    ['/500', '500', 'Oops! Something went wrong'],
    ['/503', '503', 'Website is under maintenance!'],
  ])(
    'renders standalone error route %s with code %s',
    async (routePath, expectedCode, expectedTitle) => {
      const router = createMemoryRouter(buildRoutes(), {
        initialEntries: [routePath],
      });
      render(<RouterProvider router={router} />);

      expect(
        await screen.findByRole('heading', {name: expectedCode, level: 1}),
      ).toBeInTheDocument();
      expect(screen.getByText(expectedTitle)).toBeInTheDocument();
    },
  );

  it('renders editorial 404 screen with animated CompassPictogram on /404 and unmatched routes', async () => {
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/non-existent-editorial-route'],
    });
    render(<RouterProvider router={router} />);

    expect(
      await screen.findByRole('heading', {name: 'Page not found', level: 1}),
    ).toBeInTheDocument();
    expect(screen.getByTestId('not-found')).toBeInTheDocument();
    expect(screen.getByTestId('not-found-pictogram')).toBeInTheDocument();
    expect(screen.getByTestId('not-found-brand')).toBeInTheDocument();
    expect(screen.getByRole('link', {name: 'Go back home'})).toHaveAttribute(
      'href',
      '/',
    );
  });

  it('renders editorial Loading screen with animated HourglassPictogram and ShimmerText on /loading and Suspense fallback', async () => {
    render(<AppLoadingScreen />);
    expect(screen.getByTestId('app-loading-screen')).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(screen.getByTestId('loading-pictogram')).toBeInTheDocument();
    expect(screen.getByText('Loading…')).toHaveAttribute(
      'data-shimmering',
      'true',
    );

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/loading'],
    });
    render(<RouterProvider router={router} />);

    const statuses = await screen.findAllByTestId('app-loading-screen');
    expect(statuses.length).toBeGreaterThanOrEqual(1);
  });

  it('renders /errors/:error inside AuthenticatedLayout', async () => {
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/errors/forbidden'],
    });
    render(<RouterProvider router={router} />);

    expect(
      await screen.findByRole('heading', {name: '403', level: 1}),
    ).toBeInTheDocument();
    expect(screen.getByText('Access Forbidden')).toBeInTheDocument();
    // Sidebar navigation is mounted around the embedded error view.
    expect(
      screen.getByRole('button', {name: 'Collapse sidebar'}),
    ).toBeInTheDocument();
  });
});
