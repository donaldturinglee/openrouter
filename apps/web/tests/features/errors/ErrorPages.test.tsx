import {render, screen} from '@testing-library/react';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {beforeEach, describe, expect, it} from 'vitest';

import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useLocaleStore} from '@/stores/locale';

describe('Error pages (/401, /403, /404, /500, /503, and /errors/:error)', () => {
  beforeEach(() => {
    useLocaleStore.getState().setLanguage('en');
    markSetupVerifiedComplete(true);
  });

  it.each([
    ['/401', '401', 'Unauthorized Access'],
    ['/403', '403', 'Access Forbidden'],
    ['/404', '404', 'Oops! Page Not Found!'],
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
